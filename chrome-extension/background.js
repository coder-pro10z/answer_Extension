/**
 * Interview Generator - Background Service Worker
 * 
 * Central orchestrator for the Chrome extension. Handles:
 * - Loading project data (questions, schema, prompt template)
 * - Message routing between popup and content scripts
 * - AutoPilot loop orchestration
 * - Data pipeline coordination (parse → validate → merge → download)
 */

// ============================================================================
// DATA STORAGE
// ============================================================================

let questionsData = null;       // Full questions.json content
let schemaData = null;          // answer_schema.json content
let promptTemplate = '';        // v2_answers_generation_prompt.md content
let slideMap = new Map();       // Map<slideId, Question[]>
let slideOrder = [];            // Ordered array of slide IDs
let allQuestionIds = new Set(); // Set of all valid question_ids

// State
let state = {
  currentSlide: 'SLIDE_01_CSHARP_FUNDAMENTALS',
  currentQuestionIndex: 0,
  totalGenerated: 0,
  duplicatesSkipped: 0,
  isRunning: false,
  lastUpdated: '',
  batchSize: 1
};

// Master answers
let masterData = { version: '1.0', generated_at: '', total_answers: 0, answers: [] };
let existingIds = new Set();

// Logs
let logs = [];
const MAX_LOGS = 1000;

// Backup counter
let backupCounter = 0;

// AutoPilot config
let autoPilotConfig = {
  delayBetweenQuestions: 5000,  // ms
  maxRetries: 3,
  responseTimeout: 120000       // ms
};

// ============================================================================
// INITIALIZATION
// ============================================================================

/**
 * Load all project data on service worker startup
 */
async function initialize() {
  try {
    // Load from chrome.storage.local first (persisted data)
    const stored = await chrome.storage.local.get([
      'state', 'masterAnswers', 'logs', 'backupCounter', 'autoPilotConfig'
    ]);

    if (stored.state) {
      state = { ...state, ...stored.state };
    }
    if (stored.masterAnswers) {
      masterData = stored.masterAnswers;
    }
    if (stored.logs) {
      logs = stored.logs;
    }
    if (stored.backupCounter) {
      backupCounter = stored.backupCounter;
    }
    if (stored.autoPilotConfig) {
      autoPilotConfig = { ...autoPilotConfig, ...stored.autoPilotConfig };
    }

    // Build existing IDs set from master data
    rebuildExistingIds();

    // Load bundled project files
    await loadProjectFiles();

    console.log('[InterviewGenerator] Initialized successfully');
    console.log(`[InterviewGenerator] ${questionsData.questions.length} questions across ${slideOrder.length} slides`);
    console.log(`[InterviewGenerator] ${masterData.answers.length} answers already generated`);
    console.log(`[InterviewGenerator] Current: ${state.currentSlide}, Q${state.currentQuestionIndex}`);

  } catch (error) {
    console.error('[InterviewGenerator] Initialization failed:', error);
  }
}

/**
 * Load bundled project files from the extension's storage directory
 */
async function loadProjectFiles() {
  try {
    const [questionsResp, schemaResp, promptResp] = await Promise.all([
      fetch(chrome.runtime.getURL('storage/questions.json')),
      fetch(chrome.runtime.getURL('storage/answer_schema.json')),
      fetch(chrome.runtime.getURL('storage/v2_answers_generation_prompt.md'))
    ]);

    questionsData = await questionsResp.json();
    schemaData = await schemaResp.json();
    promptTemplate = await promptResp.text();

    // Build slide map
    slideMap = new Map();
    questionsData.questions.forEach(q => {
      allQuestionIds.add(q.question_id);
      if (!slideMap.has(q.primary_slide_id)) {
        slideMap.set(q.primary_slide_id, []);
      }
      slideMap.get(q.primary_slide_id).push(q);
    });

    // Build ordered slide list
    slideOrder = Array.from(slideMap.keys()).sort((a, b) => {
      const numA = parseInt(a.match(/SLIDE_(\d+)/)?.[1] || '0');
      const numB = parseInt(b.match(/SLIDE_(\d+)/)?.[1] || '0');
      return numA - numB;
    });

  } catch (error) {
    console.error('[InterviewGenerator] Failed to load project files:', error);
    throw error;
  }
}

/**
 * Rebuild the set of existing question IDs from master data
 */
function rebuildExistingIds() {
  existingIds = new Set();
  if (masterData && masterData.answers) {
    masterData.answers.forEach(a => {
      if (a.question_id) existingIds.add(a.question_id);
    });
  }
}

// ============================================================================
// STATE MANAGEMENT
// ============================================================================

/**
 * Update state and persist
 */
async function updateState(partial) {
  state = { ...state, ...partial, lastUpdated: new Date().toISOString() };
  await chrome.storage.local.set({ state });
  // Broadcast state change to popup
  broadcastMessage({ type: 'STATE_CHANGED', state });
}

/**
 * Advance to the next question/slide
 */
async function advanceToNextQuestion() {
  const currentSlideQuestions = slideMap.get(state.currentSlide) || [];
  let nextIndex = state.currentQuestionIndex + state.batchSize;

  if (nextIndex >= currentSlideQuestions.length) {
    // Move to next slide
    const currentSlideIdx = slideOrder.indexOf(state.currentSlide);
    if (currentSlideIdx < slideOrder.length - 1) {
      await updateState({
        currentSlide: slideOrder[currentSlideIdx + 1],
        currentQuestionIndex: 0
      });
    } else {
      // All slides complete
      await updateState({
        isRunning: false,
        currentQuestionIndex: currentSlideQuestions.length
      });
      addLog('AUTOPILOT', 'ALL', 'SUCCESS', { message: 'All slides complete!' });
    }
  } else {
    await updateState({ currentQuestionIndex: nextIndex });
  }
}

/**
 * Get current progress info
 */
function getProgress() {
  const currentSlideQuestions = slideMap.get(state.currentSlide) || [];
  const totalQuestions = questionsData ? questionsData.questions.length : 0;

  return {
    currentSlide: state.currentSlide,
    currentQuestionIndex: state.currentQuestionIndex,
    currentSlideTotal: currentSlideQuestions.length,
    currentSlideCompleted: Math.min(state.currentQuestionIndex, currentSlideQuestions.length),
    totalGenerated: masterData.answers.length,
    totalQuestions: totalQuestions,
    percentage: totalQuestions > 0 ? Math.round((masterData.answers.length / totalQuestions) * 100) : 0,
    duplicatesSkipped: state.duplicatesSkipped,
    isRunning: state.isRunning,
    slideCount: slideOrder.length,
    currentSlideIndex: slideOrder.indexOf(state.currentSlide),
    batchSize: state.batchSize
  };
}

// ============================================================================
// PROMPT GENERATION
// ============================================================================

/**
 * Generate a prompt for the current state
 */
function generatePrompt(slideId, questionIndex, batchSize, isContinue = false) {
  const questions = slideMap.get(slideId) || [];
  const batch = questions.slice(questionIndex, questionIndex + batchSize);

  if (batch.length === 0) {
    return { success: false, error: 'No questions found for this position' };
  }

  let prompt = promptTemplate.trim() + '\n\n---\n\n';

  if (isContinue) {
    prompt += 'Continue generating. ';
  }

  prompt += `Generate answers for the following questions from ${slideId}:\n\n`;

  batch.forEach((q, i) => {
    prompt += `Question ${i + 1}:\n`;
    prompt += `- question_id: ${q.question_id}\n`;
    prompt += `- question: ${q.question}\n\n`;
  });

  prompt += `Output a single JSON object with an "answers" array containing exactly ${batch.length} ${batch.length === 1 ? 'entry' : 'entries'}, one per question above.\n`;
  prompt += `Do NOT include any text before or after the JSON. Output ONLY the JSON object.`;

  return {
    success: true,
    prompt: prompt,
    questions: batch.map(q => q.question_id),
    slideId: slideId,
    batchSize: batch.length
  };
}

/**
 * Generate prompt for specific missing question IDs
 */
function generateMissingPrompt(slideId, missingQuestionIds) {
  const allQuestions = slideMap.get(slideId) || [];
  const missing = allQuestions.filter(q => missingQuestionIds.includes(q.question_id));

  if (missing.length === 0) {
    return { success: false, error: 'No matching missing questions found' };
  }

  let prompt = promptTemplate.trim() + '\n\n---\n\n';
  prompt += `Generate answers for the following MISSING questions from ${slideId}:\n\n`;

  missing.forEach((q, i) => {
    prompt += `Question ${i + 1}:\n`;
    prompt += `- question_id: ${q.question_id}\n`;
    prompt += `- question: ${q.question}\n\n`;
  });

  prompt += `Output a single JSON object with an "answers" array containing exactly ${missing.length} ${missing.length === 1 ? 'entry' : 'entries'}, one per question above.\n`;
  prompt += `Do NOT include any text before or after the JSON. Output ONLY the JSON object.`;

  return {
    success: true,
    prompt: prompt,
    questions: missing.map(q => q.question_id),
    slideId: slideId,
    batchSize: missing.length
  };
}

// ============================================================================
// VALIDATION
// ============================================================================

const REQUIRED_STRING_FIELDS = [
  'question_id', 'definition', 'technical_explanation',
  'real_project_example', 'best_practice', 'interview_answer'
];

const REQUIRED_OBJECT_FIELDS = {
  'architecture_note': ['description', 'mermaid_graph'],
  'troubleshooting': ['description', 'table'],
  'differentiator': ['description', 'comparison_table']
};

/**
 * Validate a parsed response
 */
function validateResponse(parsedData) {
  const errors = [];
  const warnings = [];
  const validAnswers = [];
  const invalidAnswers = [];

  if (!parsedData || !Array.isArray(parsedData.answers)) {
    return { isValid: false, errors: ['Response does not contain an "answers" array'], warnings, validAnswers, invalidAnswers };
  }

  parsedData.answers.forEach((answer, index) => {
    const answerErrors = [];
    const answerWarnings = [];

    // Check question_id
    if (!answer.question_id || typeof answer.question_id !== 'string') {
      answerErrors.push(`Answer ${index}: missing or invalid question_id`);
    } else {
      // Check if known question
      if (!allQuestionIds.has(answer.question_id)) {
        answerWarnings.push(`Answer ${index}: question_id "${answer.question_id}" not found in questions.json`);
      }
      // Check duplicate
      if (existingIds.has(answer.question_id)) {
        answerWarnings.push(`Answer ${index}: question_id "${answer.question_id}" already exists in master (duplicate)`);
        invalidAnswers.push({ answer, reason: 'duplicate' });
        warnings.push(...answerWarnings);
        return; // Skip this answer
      }
    }

    // Check required string fields
    REQUIRED_STRING_FIELDS.forEach(field => {
      if (!answer[field] || typeof answer[field] !== 'string' || answer[field].trim() === '') {
        answerErrors.push(`Answer ${index} (${answer.question_id || 'unknown'}): missing or empty field "${field}"`);
      }
    });

    // Check required object fields
    Object.entries(REQUIRED_OBJECT_FIELDS).forEach(([field, subFields]) => {
      if (!answer[field] || typeof answer[field] !== 'object' || Array.isArray(answer[field])) {
        answerErrors.push(`Answer ${index} (${answer.question_id || 'unknown'}): "${field}" must be an object, not a ${typeof answer[field]}`);
      } else {
        subFields.forEach(sf => {
          if (typeof answer[field][sf] !== 'string') {
            answerErrors.push(`Answer ${index} (${answer.question_id || 'unknown'}): "${field}.${sf}" must be a string`);
          }
        });
      }
    });

    // Check follow_up_questions
    if (!Array.isArray(answer.follow_up_questions)) {
      answerErrors.push(`Answer ${index} (${answer.question_id || 'unknown'}): "follow_up_questions" must be an array`);
    }

    // Generate validation_metadata
    answer.validation_metadata = generateValidationMetadata(answer);

    if (answerErrors.length > 0) {
      errors.push(...answerErrors);
      invalidAnswers.push({ answer, reason: 'validation_failed', errors: answerErrors });
    } else {
      validAnswers.push(answer);
    }
    warnings.push(...answerWarnings);
  });

  return {
    isValid: errors.length === 0,
    errors,
    warnings,
    validAnswers,
    invalidAnswers
  };
}

/**
 * Generate validation_metadata for an answer
 */
function generateValidationMetadata(answer) {
  const missingFields = [];
  REQUIRED_STRING_FIELDS.forEach(f => {
    if (!answer[f] || typeof answer[f] !== 'string' || answer[f].trim() === '') missingFields.push(f);
  });

  const mermaidGraph = answer.architecture_note?.mermaid_graph || '';
  const table = answer.troubleshooting?.table || '';
  const compTable = answer.differentiator?.comparison_table || '';

  const mermaidKeywords = ['graph', 'flowchart', 'sequenceDiagram', 'classDiagram', 'stateDiagram', 'erDiagram', 'gantt', 'pie', 'gitGraph'];

  return {
    has_mermaid: mermaidGraph.trim() !== '',
    mermaid_syntax_valid: mermaidGraph.trim() === '' || mermaidKeywords.some(k => mermaidGraph.trim().startsWith(k)),
    has_table: table.trim() !== '' || compTable.trim() !== '',
    has_valid_table: (table.includes('|') || compTable.includes('|')),
    is_complete: missingFields.length === 0,
    missing_fields: missingFields
  };
}

// ============================================================================
// RESPONSE PARSING
// ============================================================================

/**
 * Parse raw response text to extract JSON
 */
function parseResponse(rawText) {
  try {
    if (!rawText || typeof rawText !== 'string') {
      return { success: false, data: null, error: 'Empty or invalid response text', rawText: '' };
    }

    let text = rawText.trim();

    // Strip markdown code fences
    text = text.replace(/```json\s*/gi, '').replace(/```\s*/g, '');

    // Find the JSON object containing "answers"
    const jsonStr = extractJsonWithAnswers(text);

    if (!jsonStr) {
      return { success: false, data: null, error: 'Could not find JSON with "answers" array in response', rawText };
    }

    // Clean trailing commas
    const cleaned = jsonStr
      .replace(/,\s*]/g, ']')
      .replace(/,\s*}/g, '}');

    const parsed = JSON.parse(cleaned);

    if (!parsed.answers || !Array.isArray(parsed.answers)) {
      return { success: false, data: null, error: 'Parsed JSON does not contain an "answers" array', rawText };
    }

    return { success: true, data: parsed, error: null, rawText };

  } catch (error) {
    return { success: false, data: null, error: `JSON parse error: ${error.message}`, rawText };
  }
}

/**
 * Extract the outermost JSON object containing "answers" using brace-depth counting
 */
function extractJsonWithAnswers(text) {
  // Find all potential starting positions of JSON objects containing "answers"
  const answersIdx = text.indexOf('"answers"');
  if (answersIdx === -1) return null;

  // Walk backwards from "answers" to find the opening brace
  let startIdx = -1;
  for (let i = answersIdx - 1; i >= 0; i--) {
    if (text[i] === '{') {
      startIdx = i;
      break;
    }
  }

  if (startIdx === -1) return null;

  // Walk forward counting braces to find the matching closing brace
  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = startIdx; i < text.length; i++) {
    const char = text[i];

    if (escape) {
      escape = false;
      continue;
    }

    if (char === '\\' && inString) {
      escape = true;
      continue;
    }

    if (char === '"' && !escape) {
      inString = !inString;
      continue;
    }

    if (inString) continue;

    if (char === '{') depth++;
    if (char === '}') {
      depth--;
      if (depth === 0) {
        return text.substring(startIdx, i + 1);
      }
    }
  }

  return null; // Unbalanced braces — truncated response
}

// ============================================================================
// MERGING
// ============================================================================

/**
 * Merge validated answers into master data
 */
async function mergeAnswers(validAnswers) {
  const added = [];
  const skipped = [];
  const before = masterData.answers.length;

  validAnswers.forEach(answer => {
    if (existingIds.has(answer.question_id)) {
      skipped.push(answer.question_id);
      return;
    }
    masterData.answers.push(answer);
    existingIds.add(answer.question_id);
    added.push(answer.question_id);
  });

  masterData.total_answers = masterData.answers.length;
  masterData.generated_at = new Date().toISOString();

  // Persist
  await chrome.storage.local.set({ masterAnswers: masterData });

  const result = {
    added,
    skipped,
    stats: { before, after: masterData.answers.length, delta: added.length }
  };

  return result;
}

/**
 * Merge from another master file (multi-chat merge)
 */
async function mergeFromFile(otherData) {
  if (!otherData || !Array.isArray(otherData.answers)) {
    return { added: [], skipped: [], stats: { before: masterData.answers.length, after: masterData.answers.length, delta: 0 }, error: 'Invalid data format' };
  }
  return mergeAnswers(otherData.answers);
}

// ============================================================================
// MISSING DETECTION
// ============================================================================

/**
 * Get missing questions analysis
 */
function getMissingAnalysis() {
  const perSlide = {};
  let totalMissing = 0;

  slideOrder.forEach(slideId => {
    const slideQuestions = slideMap.get(slideId) || [];
    const expectedIds = slideQuestions.map(q => q.question_id);
    const generatedIds = expectedIds.filter(id => existingIds.has(id));
    const missingIds = expectedIds.filter(id => !existingIds.has(id));

    perSlide[slideId] = {
      expected: expectedIds.length,
      generated: generatedIds.length,
      missing: missingIds.length,
      missingIds: missingIds,
      percentage: expectedIds.length > 0 ? Math.round((generatedIds.length / expectedIds.length) * 100) : 100
    };

    totalMissing += missingIds.length;
  });

  return {
    total: questionsData ? questionsData.questions.length : 0,
    generated: masterData.answers.length,
    missing: totalMissing,
    perSlide
  };
}

// ============================================================================
// LOGGING
// ============================================================================

/**
 * Add a log entry
 */
async function addLog(action, questionId, result, details = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    action,
    questionId,
    result,
    details
  };

  logs.unshift(entry);
  if (logs.length > MAX_LOGS) {
    logs = logs.slice(0, MAX_LOGS);
  }

  await chrome.storage.local.set({ logs });
  return entry;
}

/**
 * Get filtered logs
 */
function getLogs(filter = {}) {
  let result = [...logs];

  if (filter.action) {
    result = result.filter(l => l.action === filter.action);
  }
  if (filter.result) {
    result = result.filter(l => l.result === filter.result);
  }
  if (filter.questionId) {
    result = result.filter(l => l.questionId && l.questionId.includes(filter.questionId));
  }

  return result.slice(0, filter.limit || 50);
}

// ============================================================================
// DOWNLOADS
// ============================================================================

/**
 * Download master JSON is now handled by popup.js to avoid MV3 Service Worker blob restrictions.
 * We just return the data.
 */
function getMasterForDownload() {
  addLog('DOWNLOAD', 'MASTER', 'PREPARE', { count: masterData.answers.length });
  return masterData;
}

/**
 * Download backup is handled by popup.js
 */
async function getBackupForDownload() {
  backupCounter++;
  await chrome.storage.local.set({ backupCounter });
  const padded = String(backupCounter).padStart(3, '0');
  addLog('BACKUP', `Backup_${padded}`, 'SUCCESS', { count: masterData.answers.length });
  return { success: true, data: masterData, filename: `GPTResponsesSlides_Backup_${padded}.json` };
}

/**
 * Download answers for a specific slide (handled by popup.js)
 */
function getSliceForDownload(slideId) {
  const slideAnswers = masterData.answers.filter(a => {
    const slideQuestions = slideMap.get(slideId) || [];
    return slideQuestions.some(q => q.question_id === a.question_id);
  });
  const data = {
    version: '1.0',
    slide_id: slideId,
    generated_at: new Date().toISOString(),
    total_answers: slideAnswers.length,
    answers: slideAnswers
  };
  return { success: true, data: data, filename: `${slideId}_Answers.json` };
}

/**
 * Download logs is handled by popup.js
 */
function getLogsForDownload() {
  const logText = logs.map(l => 
    `[${l.timestamp}] [${l.action}] [${l.questionId}] ${l.result} - ${JSON.stringify(l.details)}`
  ).join('\n');
  return { success: true, data: logText, filename: 'InterviewGenerator_Logs.txt' };
}

/**
 * Auto-backup if interval reached
 */
async function autoBackup(interval = 10) {
  const sinceLastBackup = masterData.answers.length % interval;
  if (sinceLastBackup === 0 && masterData.answers.length > 0) {
    await downloadBackup();
  }
}

// ============================================================================
// SEARCH
// ============================================================================

/**
 * Search for a question by ID prefix
 */
function searchQuestion(query) {
  if (!questionsData) return [];

  const q = query.toUpperCase();
  const results = questionsData.questions
    .filter(question => question.question_id.includes(q) || question.question.toUpperCase().includes(q))
    .map(question => ({
      ...question,
      isGenerated: existingIds.has(question.question_id)
    }));

  return results.slice(0, 20);
}

// ============================================================================
// AUTOPILOT
// ============================================================================

let autoPilotActive = false;
let autoPilotTabId = null;

/**
 * Start the AutoPilot loop
 */
async function startAutoPilot(tabId) {
  if (autoPilotActive) return;

  autoPilotActive = true;
  autoPilotTabId = tabId;
  await updateState({ isRunning: true });
  addLog('AUTOPILOT', 'START', 'SUCCESS', { slide: state.currentSlide, question: state.currentQuestionIndex });

  runAutoPilotLoop();
}

/**
 * Stop the AutoPilot
 */
async function stopAutoPilot() {
  autoPilotActive = false;
  await updateState({ isRunning: false });
  addLog('AUTOPILOT', 'STOP', 'SUCCESS', { slide: state.currentSlide, question: state.currentQuestionIndex });
  broadcastMessage({ type: 'AUTOPILOT_STOPPED' });
}

/**
 * Main AutoPilot loop
 */
async function runAutoPilotLoop() {
  let retries = 0;

  while (autoPilotActive) {
    try {
      // Check if all done
      const progress = getProgress();
      if (progress.totalGenerated >= progress.totalQuestions) {
        await stopAutoPilot();
        broadcastMessage({ type: 'AUTOPILOT_COMPLETE' });
        return;
      }

      // Generate prompt
      const promptResult = generatePrompt(state.currentSlide, state.currentQuestionIndex, state.batchSize);
      if (!promptResult.success) {
        addLog('ERROR', state.currentSlide, 'FAILED', { error: promptResult.error });
        await advanceToNextQuestion();
        continue;
      }

      broadcastMessage({ type: 'AUTOPILOT_STATUS', status: `Sending prompt for ${promptResult.questions.join(', ')}...` });

      // Send prompt to content script
      const injectResult = await sendToContentScript(autoPilotTabId, {
        type: 'INJECT_PROMPT',
        prompt: promptResult.prompt
      });

      if (!injectResult || !injectResult.success) {
        addLog('ERROR', promptResult.questions[0], 'FAILED', { error: 'Failed to inject prompt' });
        retries++;
        if (retries >= autoPilotConfig.maxRetries) {
          await stopAutoPilot();
          broadcastMessage({ type: 'AUTOPILOT_ERROR', error: 'Max retries reached for prompt injection' });
          return;
        }
        await sleep(2000);
        continue;
      }

      broadcastMessage({ type: 'AUTOPILOT_STATUS', status: 'Waiting for ChatGPT response...' });

      // Wait for completion
      const waitResult = await sendToContentScript(autoPilotTabId, {
        type: 'WAIT_FOR_COMPLETION',
        timeout: autoPilotConfig.responseTimeout
      });

      if (!waitResult || !waitResult.success) {
        addLog('ERROR', promptResult.questions[0], 'FAILED', { error: 'Response timeout or detection failed' });
        retries++;
        if (retries >= autoPilotConfig.maxRetries) {
          await stopAutoPilot();
          broadcastMessage({ type: 'AUTOPILOT_ERROR', error: 'Response timeout after max retries' });
          return;
        }
        await sleep(2000);
        continue;
      }

      broadcastMessage({ type: 'AUTOPILOT_STATUS', status: 'Extracting response...' });

      // Extract response
      const extractResult = await sendToContentScript(autoPilotTabId, {
        type: 'EXTRACT_RESPONSE'
      });

      if (!extractResult || !extractResult.success || !extractResult.text) {
        addLog('ERROR', promptResult.questions[0], 'FAILED', { error: 'Failed to extract response text' });
        retries++;
        if (retries >= autoPilotConfig.maxRetries) {
          await stopAutoPilot();
          broadcastMessage({ type: 'AUTOPILOT_ERROR', error: 'Response extraction failed after max retries' });
          return;
        }
        await sleep(2000);
        continue;
      }

      // Parse response
      const parsed = parseResponse(extractResult.text);
      if (!parsed.success) {
        addLog('ERROR', promptResult.questions[0], 'FAILED', { error: parsed.error });
        retries++;
        if (retries >= autoPilotConfig.maxRetries) {
          await stopAutoPilot();
          broadcastMessage({ type: 'AUTOPILOT_ERROR', error: `Parse failed: ${parsed.error}` });
          return;
        }
        await sleep(2000);
        continue;
      }

      // Validate
      const validation = validateResponse(parsed.data);
      if (validation.validAnswers.length === 0) {
        addLog('VALIDATE', promptResult.questions[0], 'FAILED', { errors: validation.errors });
        retries++;
        if (retries >= autoPilotConfig.maxRetries) {
          await stopAutoPilot();
          broadcastMessage({ type: 'AUTOPILOT_ERROR', error: `Validation failed: ${validation.errors.join('; ')}` });
          return;
        }
        await sleep(2000);
        continue;
      }

      // Merge valid answers
      const mergeResult = await mergeAnswers(validation.validAnswers);

      // Log results
      mergeResult.added.forEach(qid => {
        addLog('GENERATE', qid, 'SUCCESS', { slide: state.currentSlide });
      });
      mergeResult.skipped.forEach(qid => {
        addLog('DUPLICATE', qid, 'SKIPPED', { slide: state.currentSlide });
      });

      // Update state
      await updateState({
        totalGenerated: masterData.answers.length,
        duplicatesSkipped: state.duplicatesSkipped + mergeResult.skipped.length
      });

      // Auto-backup
      await autoBackup();

      // Advance to next question
      await advanceToNextQuestion();

      // Reset retries on success
      retries = 0;

      // Broadcast progress
      broadcastMessage({ type: 'AUTOPILOT_PROGRESS', progress: getProgress(), mergeResult });

      // Delay before next question
      await sleep(autoPilotConfig.delayBetweenQuestions);

    } catch (error) {
      console.error('[InterviewGenerator] AutoPilot error:', error);
      addLog('ERROR', state.currentSlide, 'FAILED', { error: error.message });
      retries++;
      if (retries >= autoPilotConfig.maxRetries) {
        await stopAutoPilot();
        broadcastMessage({ type: 'AUTOPILOT_ERROR', error: `Unexpected error: ${error.message}` });
        return;
      }
      await sleep(2000);
    }
  }
}

// ============================================================================
// MESSAGE HANDLING
// ============================================================================

/**
 * Handle messages from popup and content scripts
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender).then(sendResponse);
  return true; // Keep the message channel open for async response
});

async function handleMessage(message, sender) {
  switch (message.type) {

    // ---- STATE ----
    case 'GET_STATE': {
      const qList = slideMap.get(state.currentSlide) || [];
      return { 
        state, 
        progress: getProgress(),
        currentSlideQuestionIds: qList.map(q => q.question_id)
      };
    }

    case 'SET_STATE':
      await updateState(message.partial);
      return { success: true, state };

    case 'RESET_STATE':
      await updateState({
        currentSlide: 'SLIDE_01_CSHARP_FUNDAMENTALS',
        currentQuestionIndex: 0,
        totalGenerated: 0,
        duplicatesSkipped: 0,
        isRunning: false,
        batchSize: 1
      });
      return { success: true };

    case 'GET_RESUME_POINT': {
      for (const slideId of slideOrder) {
        const questions = slideMap.get(slideId) || [];
        const missingIndex = questions.findIndex(q => !existingIds.has(q.question_id));
        if (missingIndex !== -1) {
          return { slideId, questionIndex: missingIndex };
        }
      }
      return { slideId: null };
    }

    // ---- PROMPT ----
    case 'GENERATE_PROMPT':
      return generatePrompt(
        message.slideId || state.currentSlide,
        message.questionIndex ?? state.currentQuestionIndex,
        message.batchSize || state.batchSize,
        message.isContinue || false
      );

    case 'GENERATE_MISSING_PROMPT':
      return generateMissingPrompt(message.slideId, message.missingIds);

    // ---- PARSE & VALIDATE (manual mode) ----
    case 'PARSE_RESPONSE':
      return parseResponse(message.text);

    case 'VALIDATE_RESPONSE':
      return validateResponse(message.data);

    case 'PROCESS_RESPONSE': {
      // Full pipeline: parse → validate → merge
      const parsed = parseResponse(message.text);
      if (!parsed.success) {
        addLog('ERROR', 'PARSE', 'FAILED', { error: parsed.error });
        return { success: false, step: 'parse', error: parsed.error };
      }

      const validation = validateResponse(parsed.data);
      if (validation.validAnswers.length === 0) {
        addLog('VALIDATE', 'BATCH', 'FAILED', { errors: validation.errors });
        return { success: false, step: 'validate', errors: validation.errors, warnings: validation.warnings };
      }

      const mergeResult = await mergeAnswers(validation.validAnswers);

      mergeResult.added.forEach(qid => addLog('GENERATE', qid, 'SUCCESS', { slide: state.currentSlide }));
      mergeResult.skipped.forEach(qid => addLog('DUPLICATE', qid, 'SKIPPED', { slide: state.currentSlide }));

      await updateState({
        totalGenerated: masterData.answers.length,
        duplicatesSkipped: state.duplicatesSkipped + mergeResult.skipped.length
      });

      await autoBackup();
      await advanceToNextQuestion();

      return {
        success: true,
        mergeResult,
        validation: { errors: validation.errors, warnings: validation.warnings, invalidCount: validation.invalidAnswers.length },
        progress: getProgress()
      };
    }

    // ---- MISSING ----
    case 'GET_MISSING':
      return getMissingAnalysis();

    // ---- SEARCH ----
    case 'SEARCH':
      return { results: searchQuestion(message.query) };

    // ---- LOGS ----
    case 'GET_LOGS':
      return { logs: getLogs(message.filter || {}) };

    case 'CLEAR_LOGS':
      logs = [];
      await chrome.storage.local.set({ logs });
      return { success: true };

    // ---- DOWNLOADS ----
    case 'DOWNLOAD_MASTER':
      return { success: true, data: getMasterForDownload() };

    case 'DOWNLOAD_BACKUP':
      return await getBackupForDownload();

    case 'DOWNLOAD_SLICE':
      return getSliceForDownload(message.slideId);

    case 'DOWNLOAD_LOGS':
      return getLogsForDownload();

    // ---- MERGE FROM FILE ----
    case 'MERGE_FROM_FILE':
      return mergeFromFile(message.data);

    // ---- MASTER DATA ----
    case 'GET_MASTER':
      return { data: masterData, count: masterData.answers.length };

    case 'CLEAR_MASTER':
      masterData = { version: '1.0', generated_at: '', total_answers: 0, answers: [] };
      existingIds = new Set();
      await chrome.storage.local.set({ masterAnswers: masterData });
      addLog('MERGE', 'CLEAR', 'SUCCESS', { message: 'Master data cleared' });
      return { success: true };

    case 'IMPORT_MASTER': {
      try {
        const importData = message.data;
        if (!importData || !Array.isArray(importData.answers)) {
          return { success: false, error: 'Invalid master data format' };
        }
        masterData = importData;
        masterData.total_answers = masterData.answers.length;
        rebuildExistingIds();
        await chrome.storage.local.set({ masterAnswers: masterData });
        await updateState({ totalGenerated: masterData.answers.length });
        addLog('MERGE', 'IMPORT', 'SUCCESS', { count: masterData.answers.length });
        return { success: true, count: masterData.answers.length };
      } catch (e) {
        return { success: false, error: e.message };
      }
    }

    // ---- SLIDES ----
    case 'GET_SLIDES':
      return {
        slides: slideOrder.map(id => ({
          id,
          questionCount: (slideMap.get(id) || []).length,
          generatedCount: (slideMap.get(id) || []).filter(q => existingIds.has(q.question_id)).length
        }))
      };

    // ---- AUTOPILOT ----
    case 'START_AUTOPILOT':
      await startAutoPilot(message.tabId);
      return { success: true };

    case 'STOP_AUTOPILOT':
      await stopAutoPilot();
      return { success: true };

    case 'SET_AUTOPILOT_CONFIG':
      autoPilotConfig = { ...autoPilotConfig, ...message.config };
      await chrome.storage.local.set({ autoPilotConfig });
      return { success: true, config: autoPilotConfig };

    case 'GET_AUTOPILOT_CONFIG':
      return { config: autoPilotConfig };

    // ---- NAVIGATE ----
    case 'JUMP_TO_SLIDE':
      await updateState({
        currentSlide: message.slideId,
        currentQuestionIndex: message.questionIndex || 0
      });
      return { success: true, state };

    default:
      return { error: `Unknown message type: ${message.type}` };
  }
}

// ============================================================================
// UTILITIES
// ============================================================================

/**
 * Send a message to the content script in a specific tab
 */
async function sendToContentScript(tabId, message) {
  try {
    const response = await chrome.tabs.sendMessage(tabId, message);
    return response;
  } catch (error) {
    console.error('[InterviewGenerator] Failed to send to content script:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Broadcast a message to all extension contexts
 */
function broadcastMessage(message) {
  try {
    chrome.runtime.sendMessage(message).catch(() => {
      // Popup might not be open — that's fine
    });
  } catch (e) {
    // Ignore errors when no listeners
  }
}

/**
 * Sleep for ms milliseconds
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ============================================================================
// START
// ============================================================================

initialize();

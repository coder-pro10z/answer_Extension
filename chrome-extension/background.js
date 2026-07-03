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

// Master answers (legacy — kept for compatibility)
let masterData = { version: '1.0', generated_at: '', total_answers: 0, answers: [] };
let existingIds = new Set();

// Stage 1 — Raw capture (all parsed answers, unvalidated, may have duplicates)
let rawAnswers = [];

// Stage 2 — Consolidated (deduplicated + validated, single source of truth for UI)
let consolidatedAnswers = { version: '1.0', generated_at: '', total_answers: 0, valid_count: 0, invalid_count: 0, answers: [] };
let consolidatedIds = new Set(); // question_ids present in consolidatedAnswers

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
      'state', 'masterAnswers', 'logs', 'backupCounter', 'autoPilotConfig',
      'rawAnswers', 'consolidatedAnswers'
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
    if (stored.rawAnswers) {
      rawAnswers = stored.rawAnswers;
    }
    if (stored.consolidatedAnswers) {
      consolidatedAnswers = stored.consolidatedAnswers;
    }

    // Build existing IDs sets
    rebuildExistingIds();
    rebuildConsolidatedIds();

    // Load bundled project files
    await loadProjectFiles();

    console.log('[InterviewGenerator] Initialized successfully');
    console.log(`[InterviewGenerator] ${questionsData.questions.length} questions across ${slideOrder.length} slides`);
    console.log(`[InterviewGenerator] ${consolidatedAnswers.answers.length} consolidated answers | ${rawAnswers.length} raw answers`);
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

    // Seed consolidatedAnswers from the bundled file if storage is empty
    await seedConsolidatedFromFile();

  } catch (error) {
    console.error('[InterviewGenerator] Failed to load project files:', error);
    throw error;
  }
}

/**
 * Seed consolidatedAnswers from storage/consolidated_answers.json if
 * chrome.storage has no consolidated data yet (first load or after clear).
 */
async function seedConsolidatedFromFile() {
  try {
    const resp = await fetch(chrome.runtime.getURL('storage/consolidated_answers.json'));
    if (!resp.ok) return; // File not found — no problem

    const fileData = await resp.json();
    const answers = fileData.answers || fileData.data || [];

    if (!Array.isArray(answers) || answers.length === 0) return;

    if (consolidatedAnswers && consolidatedAnswers.answers && consolidatedAnswers.answers.length >= answers.length) {
      // Already populated from chrome.storage and is up to date — skip seeding
      console.log(`[InterviewGenerator] Consolidated already loaded from storage: ${consolidatedAnswers.answers.length} answers`);
      return;
    }

    consolidatedAnswers = {
      version: fileData.version || '1.0',
      generated_at: fileData.last_updated || fileData.generated_at || new Date().toISOString(),
      total_answers: answers.length,
      valid_count: answers.length,
      invalid_count: 0,
      answers: answers
    };

    // Also seed and clean rawAnswers from the same file if empty or bloated with duplicates
    if (rawAnswers.length < answers.length || rawAnswers.length > answers.length * 1.5) {
      rawAnswers = answers.map(a => ({
        ...a,
        _captured_at: a._captured_at || fileData.last_updated || new Date().toISOString(),
        _source_slide: a._source_slide || 'SEEDED_FROM_FILE'
      }));
      await chrome.storage.local.set({ rawAnswers });
    }

    // Keep legacy masterData in sync for compatibility
    if (masterData.answers.length < answers.length) {
      masterData = {
        version: fileData.version || '1.0',
        generated_at: fileData.last_updated || fileData.generated_at || new Date().toISOString(),
        total_answers: answers.length,
        answers: answers
      };
      await chrome.storage.local.set({ masterAnswers: masterData });
      rebuildExistingIds();
    }

    await chrome.storage.local.set({ consolidatedAnswers });
    rebuildConsolidatedIds();

    console.log(`[InterviewGenerator] Seeded consolidatedAnswers from file: ${answers.length} answers, ${consolidatedIds.size} unique IDs`);
  } catch (err) {
    // Not a fatal error — the file may not exist or may be malformed
    console.warn('[InterviewGenerator] Could not seed from consolidated_answers.json:', err.message);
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

/**
 * Rebuild consolidatedIds from consolidatedAnswers (Stage 2 source of truth)
 */
function rebuildConsolidatedIds() {
  consolidatedIds = new Set();
  if (consolidatedAnswers && consolidatedAnswers.answers) {
    consolidatedAnswers.answers.forEach(a => {
      if (a.question_id) consolidatedIds.add(a.question_id);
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
  const consolidatedCount = consolidatedAnswers.answers.length;

  return {
    currentSlide: state.currentSlide,
    currentQuestionIndex: state.currentQuestionIndex,
    currentSlideTotal: currentSlideQuestions.length,
    currentSlideCompleted: Math.min(state.currentQuestionIndex, currentSlideQuestions.length),
    totalGenerated: consolidatedCount,          // Stage 2 is the source of truth for UI
    rawCaptured: rawAnswers.length,             // Stage 1 raw pool size
    totalQuestions: totalQuestions,
    percentage: totalQuestions > 0 ? Math.round((consolidatedCount / totalQuestions) * 100) : 0,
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

    // Clean trailing commas and sanitize control characters
    let cleaned = jsonStr
      .replace(/,\s*]/g, ']')
      .replace(/,\s*}/g, '}');

    // Remove non-breaking spaces and zero-width chars
    cleaned = cleaned.replace(/\u00A0/g, ' ').replace(/[\u200B-\u200D\uFEFF]/g, '');

    // Helper to check if a quote at idx is truly ending a string or key
    function isRealQuoteEnd(str, idx) {
      let j = idx + 1;
      while (j < str.length && (str[j] === ' ' || str[j] === '\t' || str[j] === '\n' || str[j] === '\r')) j++;
      if (j >= str.length) return true;
      const c = str[j];
      if (c === '}' || c === ']') return true;
      if (c === ':' || c === ',') {
        let k = j + 1;
        while (k < str.length && (str[k] === ' ' || str[k] === '\t' || str[k] === '\n' || str[k] === '\r')) k++;
        if (k >= str.length) return true;
        const c2 = str[k];
        if (c2 === '"' || c2 === '{' || c2 === '[' || (c2 >= '0' && c2 <= '9') || c2 === '-' || c2 === 't' || c2 === 'f' || c2 === 'n') {
          return true;
        }
        return false;
      }
      return false;
    }

    // State machine to escape unescaped quotes, newlines, and tabs inside JSON strings
    let sanitized = '';
    let inString = false;
    let escapeNext = false;
    for (let i = 0; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (escapeNext) { sanitized += ch; escapeNext = false; continue; }
      if (ch === '\\' && inString) { escapeNext = true; sanitized += ch; continue; }
      if (ch === '"') {
        if (inString) {
          if (!isRealQuoteEnd(cleaned, i)) {
            // Unescaped quote inside string! Escape it!
            sanitized += '\\"';
            continue;
          }
        }
        inString = !inString;
        sanitized += ch;
        continue;
      }
      if (inString) {
        if (ch === '\n') { sanitized += '\\n'; continue; }
        if (ch === '\r') { sanitized += '\\r'; continue; }
        if (ch === '\t') { sanitized += '\\t'; continue; }
      }
      sanitized += ch;
    }

    let parsed;
    try {
      parsed = JSON.parse(sanitized);
    } catch (parseErr) {
      const match = parseErr.message.match(/position\s+(\d+)/i);
      let snippet = '';
      if (match && match[1]) {
        const pos = parseInt(match[1], 10);
        const start = Math.max(0, pos - 40);
        const end = Math.min(sanitized.length, pos + 40);
        snippet = ` [Around text: "${sanitized.substring(start, pos)} ---> ERROR <--- ${sanitized.substring(pos, end)}"]`;
      }
      return { success: false, data: null, error: `JSON parse error: ${parseErr.message}${snippet}`, rawText };
    }

    let answersArray = null;
    if (Array.isArray(parsed)) {
      answersArray = parsed;
    } else if (parsed && typeof parsed === 'object') {
      answersArray = parsed.answers || parsed.Answers || parsed.answer || parsed.data || parsed.questions || parsed.results || parsed.items || null;
      if (!answersArray) {
        for (const key of Object.keys(parsed)) {
          if (Array.isArray(parsed[key]) && parsed[key].length > 0 && typeof parsed[key][0] === 'object' && parsed[key][0].question_id) {
            answersArray = parsed[key];
            break;
          }
        }
      }
    }

    if (!answersArray || !Array.isArray(answersArray)) {
      return { success: false, data: null, error: 'Parsed JSON does not contain an array of answers (with question_id)', rawText };
    }

    const normalizedData = { answers: answersArray };
    return { success: true, data: normalizedData, error: null, rawText };

  } catch (error) {
    return { success: false, data: null, error: `JSON parse error: ${error.message}`, rawText };
  }
}

/**
 * Extract the outermost JSON object or array containing "question_id" / "answers"
 */
function extractJsonWithAnswers(text) {
  if (!text) return null;
  const norm = text.replace(/[“”]/g, '"');

  if (!norm.includes('"question_id"') && !/["']answers?["']/i.test(norm)) return null;

  const candidates = [];
  let depth = 0;
  let startIdx = -1;
  let inString = false;
  let escape = false;

  for (let i = 0; i < norm.length; i++) {
    const char = norm[i];
    if (escape) { escape = false; continue; }
    if (char === '\\' && inString) { escape = true; continue; }
    if (char === '"') { inString = !inString; continue; }
    if (inString) continue;

    if (char === '{' || char === '[') {
      if (depth === 0) startIdx = i;
      depth++;
    } else if (char === '}' || char === ']') {
      depth--;
      if (depth === 0 && startIdx !== -1) {
        const candidate = norm.substring(startIdx, i + 1);
        if (candidate.includes('"question_id"') || /["']answers?["']/i.test(candidate)) {
          candidates.push(candidate);
        }
        startIdx = -1;
      }
      if (depth < 0) depth = 0;
    }
  }

  if (candidates.length > 0) {
    return candidates[candidates.length - 1];
  }

  if (startIdx !== -1) {
    const partial = norm.substring(startIdx);
    if (partial.includes('"question_id"') || /["']answers?["']/i.test(partial)) return partial;
  }

  return null;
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
    // Use consolidatedIds as source of truth (Stage 2)
    const generatedIds = expectedIds.filter(id => consolidatedIds.has(id));
    const missingIds = expectedIds.filter(id => !consolidatedIds.has(id));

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
    generated: consolidatedAnswers.answers.length, // Stage 2
    rawCaptured: rawAnswers.length,                // Stage 1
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

      broadcastMessage({ type: 'PIPELINE_STAGE', stage: 'INJECTING', question: promptResult.questions[0] });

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

      broadcastMessage({ type: 'PIPELINE_STAGE', stage: 'WAITING', question: promptResult.questions[0] });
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

      broadcastMessage({ type: 'PIPELINE_STAGE', stage: 'EXTRACTING', question: promptResult.questions[0] });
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

      broadcastMessage({ type: 'PIPELINE_STAGE', stage: 'PARSING', question: promptResult.questions[0] });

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

      // Stage 1 — Append raw answers immediately after successful parse
      const rawItems = parsed.data.answers.map(a => ({
        ...a,
        _captured_at: new Date().toISOString(),
        _source_slide: state.currentSlide
      }));
      rawAnswers.push(...rawItems);
      await chrome.storage.local.set({ rawAnswers });
      broadcastMessage({ type: 'PIPELINE_STAGE', stage: 'RAW_SAVED', question: promptResult.questions[0], rawCount: rawAnswers.length });

      broadcastMessage({ type: 'PIPELINE_STAGE', stage: 'VALIDATING', question: promptResult.questions[0] });

      // Validate
      const validation = validateResponse(parsed.data);
      if (validation.validAnswers.length === 0) {
        const errorMsg = validation.errors.join('; ') || validation.warnings.join('; ') || 'No valid answers found in response';
        addLog('VALIDATE', promptResult.questions[0], 'FAILED', { errors: validation.errors, error: errorMsg });
        retries++;
        if (retries >= autoPilotConfig.maxRetries) {
          await stopAutoPilot();
          broadcastMessage({ type: 'AUTOPILOT_ERROR', error: `Validation failed: ${errorMsg}` });
          return;
        }
        await sleep(2000);
        continue;
      }

      // Merge valid answers into legacy masterData (compatibility)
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
        totalGenerated: rawAnswers.length,
        duplicatesSkipped: state.duplicatesSkipped + mergeResult.skipped.length
      });

      // Auto-backup
      await autoBackup();

      // Advance to next question
      await advanceToNextQuestion();

      // Compute next question info for auto-increment
      const nextSlideQs = slideMap.get(state.currentSlide) || [];
      const nextQId = nextSlideQs[state.currentQuestionIndex]?.question_id || '';

      // Reset retries on success
      retries = 0;

      broadcastMessage({ type: 'PIPELINE_STAGE', stage: 'DONE', question: promptResult.questions[0] });

      // Broadcast progress and auto-increment signal
      broadcastMessage({ type: 'AUTOPILOT_PROGRESS', progress: getProgress(), mergeResult });
      broadcastMessage({
        type: 'QUESTION_PROCESSED',
        newSlide: state.currentSlide,
        newIndex: state.currentQuestionIndex,
        nextQuestionId: nextQId,
        rawCount: rawAnswers.length
      });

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
      // Resume from first question NOT in consolidatedAnswers (Stage 2 source of truth)
      for (const slideId of slideOrder) {
        const questions = slideMap.get(slideId) || [];
        const missingIndex = questions.findIndex(q => !consolidatedIds.has(q.question_id));
        if (missingIndex !== -1) {
          const nextQId = questions[missingIndex]?.question_id || '';
          return { slideId, questionIndex: missingIndex, nextQuestionId: nextQId };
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

      // Stage 1 — Append raw answers immediately after successful parse
      const rawItems = parsed.data.answers.map(a => ({
        ...a,
        _captured_at: new Date().toISOString(),
        _source_slide: state.currentSlide
      }));
      rawAnswers.push(...rawItems);
      await chrome.storage.local.set({ rawAnswers });

      const validation = validateResponse(parsed.data);
      if (validation.validAnswers.length === 0) {
        const errorMsg = validation.errors.join('; ') || validation.warnings.join('; ') || 'No valid answers found in response';
        addLog('VALIDATE', 'BATCH', 'FAILED', { errors: validation.errors, error: errorMsg });
        return { success: false, step: 'validate', error: errorMsg, errors: validation.errors, warnings: validation.warnings };
      }

      const mergeResult = await mergeAnswers(validation.validAnswers);

      mergeResult.added.forEach(qid => addLog('GENERATE', qid, 'SUCCESS', { slide: state.currentSlide }));
      mergeResult.skipped.forEach(qid => addLog('DUPLICATE', qid, 'SKIPPED', { slide: state.currentSlide }));

      await updateState({
        totalGenerated: rawAnswers.length,
        duplicatesSkipped: state.duplicatesSkipped + mergeResult.skipped.length
      });

      await autoBackup();
      await advanceToNextQuestion();

      const nextSlideQs2 = slideMap.get(state.currentSlide) || [];
      const nextQId2 = nextSlideQs2[state.currentQuestionIndex]?.question_id || '';

      broadcastMessage({
        type: 'QUESTION_PROCESSED',
        newSlide: state.currentSlide,
        newIndex: state.currentQuestionIndex,
        nextQuestionId: nextQId2,
        rawCount: rawAnswers.length
      });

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

    // ---- RAW ANSWERS (Stage 1) ----
    case 'GET_RAW_ANSWERS':
      return { success: true, data: rawAnswers, count: rawAnswers.length };

    case 'DOWNLOAD_RAW': {
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      return {
        success: true,
        data: { version: '1.0', generated_at: new Date().toISOString(), total: rawAnswers.length, answers: rawAnswers },
        filename: `GPTResponses_${ts}.json`
      };
    }

    case 'CLEAR_RAW_ANSWERS':
      rawAnswers = [];
      await chrome.storage.local.set({ rawAnswers });
      addLog('CLEAR', 'RAW', 'SUCCESS', { message: 'Raw answers cleared' });
      return { success: true };

    case 'CLEAN_RAW_ANSWERS': {
      const beforeCount = rawAnswers.length;
      const deduped = new Map();
      rawAnswers.forEach(a => {
        if (!a || !a.question_id) return;
        if (!deduped.has(a.question_id) || JSON.stringify(a).length > JSON.stringify(deduped.get(a.question_id)).length) {
          deduped.set(a.question_id, a);
        }
      });
      rawAnswers = Array.from(deduped.values());
      await chrome.storage.local.set({ rawAnswers });
      addLog('CLEAN', 'RAW', 'SUCCESS', { before: beforeCount, after: rawAnswers.length });
      return { success: true, before: beforeCount, after: rawAnswers.length };
    }

    case 'APPEND_RAW_ANSWERS': {
      const newItems = (message.answers || []).map(a => ({
        ...a,
        _captured_at: a._captured_at || new Date().toISOString(),
        _source_slide: a._source_slide || state.currentSlide
      }));
      rawAnswers.push(...newItems);
      await chrome.storage.local.set({ rawAnswers });
      return { success: true, count: rawAnswers.length };
    }

    // ---- CONSOLIDATED ANSWERS (Stage 2) ----
    case 'CONSOLIDATE_ANSWERS': {
      try {
        if (rawAnswers.length === 0) {
          return { success: false, error: 'No raw answers to consolidate' };
        }
        // Deduplicate by question_id — last occurrence wins
        const deduped = new Map();
        rawAnswers.forEach(a => {
          if (a.question_id) deduped.set(a.question_id, a);
        });
        const dedupedArray = Array.from(deduped.values());
        const duplicatesRemoved = rawAnswers.length - dedupedArray.length;

        // Validate the deduplicated set
        const validation = validateResponse({ answers: dedupedArray });

        consolidatedAnswers = {
          version: '1.0',
          generated_at: new Date().toISOString(),
          total_answers: validation.validAnswers.length,
          valid_count: validation.validAnswers.length,
          invalid_count: validation.invalidAnswers.length,
          answers: validation.validAnswers
        };

        await chrome.storage.local.set({ consolidatedAnswers });
        rebuildConsolidatedIds();

        // Clean up rawAnswers pool to match the deduplicated valid set
        rawAnswers = [...validation.validAnswers];
        await chrome.storage.local.set({ rawAnswers });

        addLog('CONSOLIDATE', 'ALL', 'SUCCESS', {
          valid: validation.validAnswers.length,
          invalid: validation.invalidAnswers.length,
          duplicatesRemoved
        });

        broadcastMessage({ type: 'CONSOLIDATED', progress: getProgress() });

        return {
          success: true,
          valid: validation.validAnswers.length,
          invalid: validation.invalidAnswers.length,
          duplicatesRemoved,
          total: rawAnswers.length,
          errors: validation.errors.slice(0, 10)
        };
      } catch (e) {
        return { success: false, error: e.message };
      }
    }

    case 'GET_CONSOLIDATED':
      return { success: true, data: consolidatedAnswers, count: consolidatedAnswers.answers.length };

    case 'DOWNLOAD_CONSOLIDATED': {
      return {
        success: true,
        data: consolidatedAnswers,
        filename: 'consolidated_answers.json'
      };
    }

    case 'IS_CONSOLIDATED': {
      // Check if a question_id is already in consolidated answers
      return { consolidated: consolidatedIds.has(message.questionId) };
    }

    case 'RESEED_FROM_FILE': {
      // Force-reload from bundled consolidated_answers.json, ignoring existing chrome.storage
      try {
        const resp = await fetch(chrome.runtime.getURL('storage/consolidated_answers.json'));
        if (!resp.ok) return { success: false, error: 'File not found in extension bundle' };

        const fileData = await resp.json();
        const answers = fileData.answers || fileData.data || [];

        if (!Array.isArray(answers) || answers.length === 0) {
          return { success: false, error: 'No answers found in file' };
        }

        consolidatedAnswers = {
          version: fileData.version || '1.0',
          generated_at: fileData.last_updated || fileData.generated_at || new Date().toISOString(),
          total_answers: answers.length,
          valid_count: answers.length,
          invalid_count: 0,
          answers: answers
        };

        // Re-seed and clean rawAnswers too so it matches the clean consolidated file without bloated duplicates
        rawAnswers = answers.map(a => ({
          ...a,
          _captured_at: a._captured_at || fileData.last_updated || new Date().toISOString(),
          _source_slide: a._source_slide || 'SEEDED_FROM_FILE'
        }));
        await chrome.storage.local.set({ rawAnswers });

        // Re-seed legacy masterData too
        masterData = {
          version: fileData.version || '1.0',
          generated_at: fileData.last_updated || fileData.generated_at || new Date().toISOString(),
          total_answers: answers.length,
          answers: answers
        };
        await chrome.storage.local.set({ masterAnswers: masterData });
        rebuildExistingIds();

        await chrome.storage.local.set({ consolidatedAnswers });
        rebuildConsolidatedIds();

        addLog('SEED', 'FILE', 'SUCCESS', { count: answers.length });
        broadcastMessage({ type: 'CONSOLIDATED', progress: getProgress() });

        return { success: true, count: answers.length };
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
          generatedCount: (slideMap.get(id) || []).filter(q => consolidatedIds.has(q.question_id)).length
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

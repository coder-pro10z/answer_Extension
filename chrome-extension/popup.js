/**
 * Interview Generator - Popup Script
 * 
 * Controls the popup dashboard UI. Communicates with the background
 * service worker via chrome.runtime.sendMessage for all operations.
 */

(function () {
  'use strict';

  // ============================================================================
  // DOM REFERENCES
  // ============================================================================

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => document.querySelectorAll(sel);

  // Progress
  const elCurrentSlide = $('#currentSlide');
  const elCurrentQuestion = $('#currentQuestion');
  const elSlideTotal = $('#slideTotal');
  const elSlideProgressBar = $('#slideProgressBar');
  const elSlideIndex = $('#slideIndex');
  const elTotalSlides = $('#totalSlides');

  // Stats
  const elTotalAnswers = $('#totalAnswers');
  const elTotalPercentage = $('#totalPercentage');
  const elTotalQuestions = $('#totalQuestions');
  const elTotalDuplicates = $('#totalDuplicates');
  const elTotalMissing = $('#totalMissing');

  // Overall
  const elOverallProgressBar = $('#overallProgressBar');
  const elOverallBadge = $('#overallBadge');

  // AutoPilot
  const elAutopilotIndicator = $('#autopilotIndicator');
  const elAutopilotStatusCard = $('#autopilotStatusCard');
  const elAutopilotMessage = $('#autopilotMessage');
  const elDelaySlider = $('#delaySlider');
  const elDelayValue = $('#delayValue');

  // Buttons
  const elGeneratePromptBtn = $('#generatePromptBtn');
  const elStartAutoPilotBtn = $('#startAutoPilotBtn');
  const elExtractBtn = $('#extractBtn');
  const elDownloadBtn = $('#downloadBtn');
  const elExportGptAnswersBtn = $('#exportGptAnswersBtn');
  const elBackupBtn = $('#backupBtn');
  const elMergeFileBtn = $('#mergeFileBtn');
  const elValidateBtn = $('#validateBtn');
  const elSyncFileMainBtn = $('#syncFileMainBtn');
  const elConsolidateBtn = $('#consolidateBtn');
  const elCleanRawBtn = $('#cleanRawBtn');
  const elDownloadLogsBtn = $('#downloadLogsBtn');
  const elEmergencyStopBtn = $('#emergencyStopBtn');

  // Pipeline stage indicator elements
  const elPipelineStages = $('#pipelineStages');
  const elPipelineQuestion = $('#pipelineQuestion');
  const elRawCaptured = $('#rawCaptured');
  const PIPELINE_STEPS = ['INJECTING','WAITING','EXTRACTING','PARSING','RAW_SAVED','VALIDATING','DONE'];


  // Search
  const elSearchInput = $('#searchInput');
  const elSearchResults = $('#searchResults');

  // Resume
  const elResumeBanner = $('#resumeBanner');
  const elResumeDetails = $('#resumeDetails');
  const elResumeBtn = $('#resumeBtn');
  const elResetBtn = $('#resetBtn');

  // Notification
  const elNotification = $('#notification');
  const elNotificationText = $('#notificationText');
  const elNotificationClose = $('#notificationClose');

  // Tabs
  const elTabs = $$('.tab');
  const elTabContents = $$('.tab-content');

  // Batch
  const elBatchBtns = $$('.batch-btn');
  const elBatchBadge = $('#batchBadge');

  // Slide list
  const elSlideList = $('#slideList');
  const elToggleSlideList = $('#toggleSlideList');
  const elJumpQuestionInput = $('#jumpQuestionInput');
  const elJumpQuestionBtn = $('#jumpQuestionBtn');
  const elJumpQuestionIdDisplay = $('#jumpQuestionIdDisplay');

  // Missing
  const elMissingSummary = $('#missingSummary');
  const elMissingList = $('#missingList');
  const elRefreshMissingBtn = $('#refreshMissingBtn');
  const elSyncFileBtn = $('#syncFileBtn');

  // Logs
  const elLogList = $('#logList');
  const elLogFilter = $('#logFilter');
  const elClearLogsBtn = $('#clearLogsBtn');

  // Settings
  const elSettingsDelay = $('#settingsDelay');
  const elSettingsDelayValue = $('#settingsDelayValue');
  const elSettingsRetries = $('#settingsRetries');
  const elSettingsTimeout = $('#settingsTimeout');
  const elSaveSettingsBtn = $('#saveSettingsBtn');
  const elImportFileInput = $('#importFileInput');
  const elImportBtn = $('#importBtn');
  const elClearMasterBtn = $('#clearMasterBtn');
  const elResetStateBtn = $('#resetStateBtn');

  // Merge file input
  const elMergeFileInput = $('#mergeFileInput');

  // ============================================================================
  // STATE
  // ============================================================================

  let currentProgress = null;
  let isAutoPilotRunning = false;
  let currentSlideQuestionIds = [];

  // ============================================================================
  // INITIALIZATION
  // ============================================================================

  async function init() {
    setupTabs();
    setupEventListeners();
    await refreshDashboard();
    await checkResumeBanner();
    await loadSettings();
  }

  // ============================================================================
  // MESSAGE HELPER
  // ============================================================================

  function sendMessage(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (response) => {
        resolve(response || {});
      });
    });
  }

  // ============================================================================
  // DASHBOARD REFRESH
  // ============================================================================

  async function refreshDashboard() {
    const result = await sendMessage({ type: 'GET_STATE' });
    if (!result || !result.progress) return;

    currentProgress = result.progress;
    const p = currentProgress;

    // Update progress card
    const slideName = p.currentSlide.replace('SLIDE_', '').replace(/_/g, ' ');
    elCurrentSlide.textContent = slideName;
    elCurrentQuestion.textContent = p.currentSlideCompleted;
    elSlideTotal.textContent = p.currentSlideTotal;
    elSlideIndex.textContent = p.currentSlideIndex + 1;
    elTotalSlides.textContent = p.slideCount;

    const slidePercent = p.currentSlideTotal > 0
      ? Math.round((p.currentSlideCompleted / p.currentSlideTotal) * 100)
      : 0;
    elSlideProgressBar.style.width = slidePercent + '%';

    // Stats
    elTotalAnswers.textContent = p.totalGenerated;          // consolidated count
    elTotalPercentage.textContent = p.percentage;
    elTotalQuestions.textContent = p.totalQuestions;
    if (elTotalDuplicates) elTotalDuplicates.textContent = p.duplicatesSkipped;
    elTotalMissing.textContent = p.totalQuestions - p.totalGenerated;
    if (elRawCaptured) elRawCaptured.textContent = p.rawCaptured || 0;

    // Overall progress
    elOverallProgressBar.style.width = p.percentage + '%';
    elOverallBadge.textContent = p.percentage + '%';

    // Batch badge
    elBatchBadge.textContent = p.batchSize;
    elBatchBtns.forEach(btn => {
      btn.classList.toggle('active', parseInt(btn.dataset.batch) === p.batchSize);
    });

    // AutoPilot state
    isAutoPilotRunning = p.isRunning;
    updateAutoPilotUI();

    // Store question IDs for the Jump UI
    if (result.currentSlideQuestionIds) {
      currentSlideQuestionIds = result.currentSlideQuestionIds;
      updateJumpQuestionDisplay();
    }
  }

  function updateJumpQuestionDisplay() {
    const qNum = parseInt(elJumpQuestionInput.value);
    if (!isNaN(qNum) && qNum > 0 && qNum <= currentSlideQuestionIds.length) {
      elJumpQuestionIdDisplay.textContent = currentSlideQuestionIds[qNum - 1];
    } else {
      elJumpQuestionIdDisplay.textContent = '';
    }
  }

  function updateAutoPilotUI() {
    if (isAutoPilotRunning) {
      elAutopilotIndicator.style.display = 'flex';
      elAutopilotStatusCard.style.display = 'block';
      elStartAutoPilotBtn.innerHTML = '<span class="btn-icon">⏸️</span> Pause AutoPilot';
      elStartAutoPilotBtn.classList.remove('btn-accent');
      elStartAutoPilotBtn.classList.add('btn-secondary');
    } else {
      elAutopilotIndicator.style.display = 'none';
      elAutopilotStatusCard.style.display = 'none';
      elStartAutoPilotBtn.innerHTML = '<span class="btn-icon">🚀</span> Start AutoPilot';
      elStartAutoPilotBtn.classList.remove('btn-secondary');
      elStartAutoPilotBtn.classList.add('btn-accent');
    }
  }

  // ============================================================================
  // RESUME CHECK
  // ============================================================================

  async function checkResumeBanner() {
    const result = await sendMessage({ type: 'GET_RESUME_POINT' });
    if (result && result.slideId) {
      const slideName = result.slideId.replace('SLIDE_', '').replace(/_/g, ' ');
      elResumeDetails.textContent = `${slideName}, Question ${result.questionIndex + 1}`;
      elResumeBanner.style.display = 'flex';
    }
  }

  // ============================================================================
  // TABS
  // ============================================================================

  function setupTabs() {
    elTabs.forEach(tab => {
      tab.addEventListener('click', () => {
        const tabName = tab.dataset.tab;

        elTabs.forEach(t => t.classList.remove('active'));
        elTabContents.forEach(tc => tc.classList.remove('active'));

        tab.classList.add('active');
        $(`#tab-${tabName}`).classList.add('active');

        // Load tab-specific data
        if (tabName === 'missing') loadMissingData();
        if (tabName === 'logs') loadLogs();
      });
    });
  }

  // ============================================================================
  // EVENT LISTENERS
  // ============================================================================

  function setupEventListeners() {
    // Generate Prompt
    elGeneratePromptBtn.addEventListener('click', handleGeneratePrompt);

    // AutoPilot
    elStartAutoPilotBtn.addEventListener('click', handleToggleAutoPilot);
    elEmergencyStopBtn.addEventListener('click', handleStopAutoPilot);

    // Extract & Merge
    elExtractBtn.addEventListener('click', handleExtractAndMerge);

    // Downloads — Raw JSON (Stage 1)
    elDownloadBtn.addEventListener('click', async () => {
      try {
        const result = await sendMessage({ type: 'DOWNLOAD_RAW' });
        if (result && result.success && result.data) {
          const blob = new Blob([JSON.stringify(result.data, null, 2)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          chrome.downloads.download({
            url: url,
            filename: result.filename || `GPTResponses_${Date.now()}.json`,
            saveAs: false
          });
          showNotification(`⬇ Downloaded ${result.data.total} raw answers`, 'success');
        } else {
          showNotification('No raw answers to download yet — run AutoPilot first', 'warning');
        }
      } catch (err) {
        showNotification('Download error: ' + err.message, 'error');
      }
    });

    // Export GPTAnswers — consolidated_answers.json (Stage 2)
    elExportGptAnswersBtn.addEventListener('click', async () => {
      try {
        const result = await sendMessage({ type: 'DOWNLOAD_CONSOLIDATED' });
        if (!result || !result.success || !result.data || !result.data.answers || result.data.answers.length === 0) {
          showNotification('No consolidated answers yet — click Consolidate first', 'warning');
          return;
        }
        const exportData = {
          "$schema": "../schemas/answer.schema.json",
          "version": "1.0",
          "last_updated": new Date().toISOString().split('T')[0],
          "total_answers": result.data.answers.length,
          "valid_count": result.data.valid_count,
          "answers": result.data.answers
        };
        if (window.showSaveFilePicker) {
          const handle = await window.showSaveFilePicker({
            suggestedName: 'consolidated_answers.json',
            types: [{ description: 'JSON Files', accept: { 'application/json': ['.json'] } }],
          });
          const writable = await handle.createWritable();
          await writable.write(JSON.stringify(exportData, null, 2));
          await writable.close();
          showNotification(`✅ Exported ${result.data.answers.length} consolidated answers!`, 'success');
        } else {
          const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          chrome.downloads.download({ url, filename: 'consolidated_answers.json', saveAs: true });
          showNotification('Download started for consolidated_answers.json', 'success');
        }
      } catch (err) {
        if (err.name !== 'AbortError') showNotification('Export error: ' + err.message, 'error');
      }
    });
    // Helper for downloading files from popup
    async function triggerDownload(messageType) {
      try {
        const result = await sendMessage({ type: messageType });
        if (result && result.success && result.data) {
          const content = typeof result.data === 'string' ? result.data : JSON.stringify(result.data, null, 2);
          const mimeType = typeof result.data === 'string' ? 'text/plain' : 'application/json';
          const blob = new Blob([content], { type: mimeType });
          const url = URL.createObjectURL(blob);
          
          chrome.downloads.download({
            url: url,
            filename: result.filename || `Download_${Date.now()}`,
            saveAs: false
          });
          showNotification('Download started', 'success');
        } else {
          showNotification('Failed to get download data', 'error');
        }
      } catch (err) {
        showNotification('Download error: ' + err.message, 'error');
      }
    }

    elBackupBtn.addEventListener('click', () => triggerDownload('DOWNLOAD_BACKUP'));
    elDownloadLogsBtn.addEventListener('click', () => triggerDownload('DOWNLOAD_LOGS'));

    // Validate
    elValidateBtn.addEventListener('click', handleValidateAll);

    // Merge file
    elMergeFileBtn.addEventListener('click', () => elMergeFileInput.click());
    elMergeFileInput.addEventListener('change', handleMergeFile);

    // Consolidate (Stage 2)
    if (elConsolidateBtn) elConsolidateBtn.addEventListener('click', handleConsolidate);

    // Sync from File (Reseed)
    if (elSyncFileMainBtn) elSyncFileMainBtn.addEventListener('click', handleReseedFromFile);
    if (elSyncFileBtn) elSyncFileBtn.addEventListener('click', handleReseedFromFile);
    if (elCleanRawBtn) elCleanRawBtn.addEventListener('click', handleCleanRaw);


    // Search
    elSearchInput.addEventListener('input', handleSearch);
    elSearchInput.addEventListener('focus', () => {
      if (elSearchInput.value.length > 0) handleSearch();
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.search-box')) {
        elSearchResults.classList.remove('visible');
      }
    });

    // Resume
    elResumeBtn.addEventListener('click', async () => {
      const result = await sendMessage({ type: 'GET_RESUME_POINT' });
      if (result && result.slideId) {
        await sendMessage({
          type: 'SET_STATE',
          partial: { currentSlide: result.slideId, currentQuestionIndex: result.questionIndex }
        });
        elResumeBanner.style.display = 'none';
        await refreshDashboard();
        showNotification('Session resumed at next missing question', 'success');
      } else {
        elResumeBanner.style.display = 'none';
        showNotification('All questions generated!', 'info');
      }
    });
    elResetBtn.addEventListener('click', async () => {
      await sendMessage({ type: 'RESET_STATE' });
      elResumeBanner.style.display = 'none';
      await refreshDashboard();
      showNotification('Progress reset', 'warning');
    });

    // Notification close
    elNotificationClose.addEventListener('click', () => {
      elNotification.style.display = 'none';
    });

    // Batch size
    elBatchBtns.forEach(btn => {
      btn.addEventListener('click', async () => {
        const batch = parseInt(btn.dataset.batch);
        await sendMessage({ type: 'SET_STATE', partial: { batchSize: batch } });
        await refreshDashboard();
      });
    });

    // Slide list toggle
    elToggleSlideList.addEventListener('click', async () => {
      const list = elSlideList;
      if (list.style.display === 'none') {
        list.style.display = 'block';
        elToggleSlideList.textContent = '▲';
        await loadSlideList();
      } else {
        list.style.display = 'none';
        elToggleSlideList.textContent = '▼';
      }
    });

    // Jump to Question
    elJumpQuestionInput.addEventListener('input', updateJumpQuestionDisplay);
    elJumpQuestionBtn.addEventListener('click', async () => {
      const qNum = parseInt(elJumpQuestionInput.value);
      if (isNaN(qNum) || qNum < 1) return;
      const stateResult = await sendMessage({ type: 'GET_STATE' });
      const currentSlide = stateResult?.state?.currentSlide;
      if (!currentSlide) return;

      // Safeguard: check if this question is already consolidated
      const targetQId = currentSlideQuestionIds[qNum - 1];
      if (targetQId) {
        const check = await sendMessage({ type: 'IS_CONSOLIDATED', questionId: targetQId });
        if (check && check.consolidated) {
          // Auto-advance to next non-consolidated question
          let nextNum = qNum + 1;
          while (nextNum <= currentSlideQuestionIds.length) {
            const nextQId = currentSlideQuestionIds[nextNum - 1];
            const nextCheck = await sendMessage({ type: 'IS_CONSOLIDATED', questionId: nextQId });
            if (!nextCheck || !nextCheck.consolidated) break;
            nextNum++;
          }
          elJumpQuestionInput.value = nextNum;
          updateJumpQuestionDisplay();
          showNotification(`⚠️ Q${qNum} (${targetQId}) already consolidated — auto-advanced to Q${nextNum}`, 'warning');
          return;
        }
      }

      await sendMessage({
        type: 'JUMP_TO_SLIDE',
        slideId: currentSlide,
        questionIndex: qNum - 1
      });
      await refreshDashboard();
      showNotification(`Jumped to Question ${qNum}`, 'info');
    });


    // Delay slider
    elDelaySlider.addEventListener('input', (e) => {
      elDelayValue.textContent = e.target.value;
    });
    elDelaySlider.addEventListener('change', async (e) => {
      await sendMessage({
        type: 'SET_AUTOPILOT_CONFIG',
        config: { delayBetweenQuestions: parseInt(e.target.value) * 1000 }
      });
    });

    // Settings
    elSettingsDelay.addEventListener('input', (e) => {
      elSettingsDelayValue.textContent = e.target.value + 's';
    });
    elSaveSettingsBtn.addEventListener('click', handleSaveSettings);

    // Import
    elImportBtn.addEventListener('click', handleImport);

    // Danger zone
    elClearMasterBtn.addEventListener('click', async () => {
      if (confirm('Are you sure you want to DELETE ALL answers? This cannot be undone.')) {
        await sendMessage({ type: 'CLEAR_MASTER' });
        await refreshDashboard();
        showNotification('All answers cleared', 'warning');
      }
    });
    elResetStateBtn.addEventListener('click', async () => {
      if (confirm('Reset progress to Slide 1, Question 0?')) {
        await sendMessage({ type: 'RESET_STATE' });
        await refreshDashboard();
        showNotification('Progress reset', 'warning');
      }
    });

    // Missing tab
    elRefreshMissingBtn.addEventListener('click', loadMissingData);

    // Logs tab
    elLogFilter.addEventListener('change', loadLogs);
    elClearLogsBtn.addEventListener('click', async () => {
      await sendMessage({ type: 'CLEAR_LOGS' });
      loadLogs();
      showNotification('Logs cleared', 'info');
    });

    // Listen for background messages
    chrome.runtime.onMessage.addListener((message) => {
      handleBackgroundMessage(message);
    });
  }

  // ============================================================================
  // GENERATE PROMPT
  // ============================================================================

  async function handleGeneratePrompt() {
    elGeneratePromptBtn.disabled = true;
    elGeneratePromptBtn.innerHTML = '<span class="btn-icon">⏳</span> Generating...';

    try {
      const result = await sendMessage({ type: 'GENERATE_PROMPT' });

      if (!result || !result.success) {
        showNotification(result?.error || 'Failed to generate prompt', 'error');
        return;
      }

      // Get the active ChatGPT tab
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

      if (tab && (tab.url?.includes('chatgpt.com') || tab.url?.includes('chat.openai.com'))) {
        // Inject directly into ChatGPT
        await chrome.tabs.sendMessage(tab.id, {
          type: 'INJECT_PROMPT',
          prompt: result.prompt
        });
        showNotification(`Prompt sent for ${result.questions.join(', ')}`, 'success');
      } else {
        // Copy to clipboard
        await chrome.tabs.sendMessage(tab.id, {
          type: 'COPY_TO_CLIPBOARD',
          text: result.prompt
        }).catch(async () => {
          // Fallback: copy via background
          await navigator.clipboard.writeText(result.prompt);
        });
        showNotification(`Prompt copied for ${result.questions.join(', ')}. Paste into ChatGPT.`, 'info');
      }

    } catch (error) {
      showNotification(`Error: ${error.message}`, 'error');
    } finally {
      elGeneratePromptBtn.disabled = false;
      elGeneratePromptBtn.innerHTML = '<span class="btn-icon">✨</span> Generate Prompt';
    }
  }

  // ============================================================================
  // EXTRACT & MERGE
  // ============================================================================

  async function handleExtractAndMerge() {
    elExtractBtn.disabled = true;
    elExtractBtn.innerHTML = '<span class="btn-icon">⏳</span> Extracting...';

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

      if (!tab || !(tab.url?.includes('chatgpt.com') || tab.url?.includes('chat.openai.com'))) {
        showNotification('Please open ChatGPT first', 'error');
        return;
      }

      // Extract response from ChatGPT DOM
      const extractResult = await chrome.tabs.sendMessage(tab.id, { type: 'EXTRACT_RESPONSE' });

      if (!extractResult || !extractResult.success) {
        showNotification(`Extraction failed: ${extractResult?.error || 'Unknown error'}`, 'error');
        return;
      }

      // Process: parse → validate → merge
      const processResult = await sendMessage({
        type: 'PROCESS_RESPONSE',
        text: extractResult.text
      });

      if (!processResult || !processResult.success) {
        const errorMsg = processResult?.error || processResult?.errors?.join('; ') || 'Processing failed';
        showNotification(`${processResult?.step || 'Error'}: ${errorMsg}`, 'error');
        return;
      }

      const mr = processResult.mergeResult;
      showNotification(
        `✅ Added ${mr.stats.delta} answers. Total: ${mr.stats.after}${mr.skipped.length > 0 ? `. Skipped ${mr.skipped.length} duplicates` : ''}`,
        'success'
      );

      await refreshDashboard();

    } catch (error) {
      showNotification(`Error: ${error.message}`, 'error');
    } finally {
      elExtractBtn.disabled = false;
      elExtractBtn.innerHTML = '<span class="btn-icon">📋</span> Extract & Merge';
    }
  }

  // ============================================================================
  // CONSOLIDATE (Stage 2)
  // ============================================================================

  async function handleConsolidate() {
    if (elConsolidateBtn) {
      elConsolidateBtn.disabled = true;
      elConsolidateBtn.innerHTML = '<span class="btn-icon">⏳</span> Consolidating...';
    }
    try {
      const result = await sendMessage({ type: 'CONSOLIDATE_ANSWERS' });
      if (!result || !result.success) {
        showNotification(`Consolidate failed: ${result?.error || 'Unknown error'}`, 'error');
        return;
      }
      showNotification(
        `✅ ${result.valid} valid  |  🔁 ${result.duplicatesRemoved} dupes removed  |  ❌ ${result.invalid} invalid`,
        'success'
      );
      await refreshDashboard();
    } catch (err) {
      showNotification('Consolidate error: ' + err.message, 'error');
    } finally {
      if (elConsolidateBtn) {
        elConsolidateBtn.disabled = false;
        elConsolidateBtn.innerHTML = '<span class="btn-icon">🔗</span> Consolidate';
      }
    }
  }

  // ============================================================================
  // RESEED FROM FILE (Sync File)
  // ============================================================================

  async function handleReseedFromFile() {
    if (elSyncFileMainBtn) {
      elSyncFileMainBtn.disabled = true;
      elSyncFileMainBtn.innerHTML = '<span class="btn-icon">⏳</span> Syncing...';
    }
    if (elSyncFileBtn) {
      elSyncFileBtn.disabled = true;
      elSyncFileBtn.innerHTML = '⏳ Syncing...';
    }
    try {
      const result = await sendMessage({ type: 'RESEED_FROM_FILE' });
      if (!result || !result.success) {
        showNotification(`Sync failed: ${result?.error || 'Unknown error'}`, 'error');
        return;
      }
      showNotification(`✅ Synced ${result.count} consolidated answers from disk!`, 'success');
      await refreshDashboard();
      if ($('#tab-missing').classList.contains('active')) {
        await loadMissingData();
      }
    } catch (err) {
      showNotification('Sync error: ' + err.message, 'error');
    } finally {
      if (elSyncFileMainBtn) {
        elSyncFileMainBtn.disabled = false;
        elSyncFileMainBtn.innerHTML = '<span class="btn-icon">📥</span> Sync File';
      }
      if (elSyncFileBtn) {
        elSyncFileBtn.disabled = false;
        elSyncFileBtn.innerHTML = '📥 Sync File';
      }
    }
  }

  async function handleCleanRaw() {
    if (elCleanRawBtn) {
      elCleanRawBtn.disabled = true;
      elCleanRawBtn.innerHTML = '<span class="btn-icon">⏳</span> Cleaning...';
    }
    try {
      const result = await sendMessage({ type: 'CLEAN_RAW_ANSWERS' });
      if (result && result.success) {
        showNotification(`🧹 Cleaned Raw pool: removed ${result.before - result.after} duplicates! (${result.after} remaining)`, 'success');
        await refreshDashboard();
      } else {
        showNotification('Failed to clean raw answers', 'error');
      }
    } catch (err) {
      showNotification('Error cleaning raw: ' + err.message, 'error');
    } finally {
      if (elCleanRawBtn) {
        elCleanRawBtn.disabled = false;
        elCleanRawBtn.innerHTML = '<span class="btn-icon">🧹</span> Clean Raw';
      }
    }
  }

  // ============================================================================
  // AUTOPILOT
  // ============================================================================

  async function handleToggleAutoPilot() {
    if (isAutoPilotRunning) {
      await handleStopAutoPilot();
    } else {
      await handleStartAutoPilot();
    }
  }

  async function handleStartAutoPilot() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!tab || !(tab.url?.includes('chatgpt.com') || tab.url?.includes('chat.openai.com'))) {
      showNotification('Please open ChatGPT first', 'error');
      return;
    }

    // Ping content script to make sure it's alive
    try {
      const ping = await chrome.tabs.sendMessage(tab.id, { type: 'PING' });
      if (!ping || !ping.success) {
        showNotification('Cannot communicate with ChatGPT page. Refresh and try again.', 'error');
        return;
      }
    } catch {
      showNotification('Content script not loaded. Refresh ChatGPT and try again.', 'error');
      return;
    }

    await sendMessage({ type: 'START_AUTOPILOT', tabId: tab.id });
    isAutoPilotRunning = true;
    updateAutoPilotUI();
    showNotification('🚀 AutoPilot started!', 'success');
  }

  async function handleStopAutoPilot() {
    await sendMessage({ type: 'STOP_AUTOPILOT' });
    isAutoPilotRunning = false;
    updateAutoPilotUI();
    showNotification('AutoPilot stopped', 'warning');
    await refreshDashboard();
  }

  // ============================================================================
  // VALIDATE ALL
  // ============================================================================

  async function handleValidateAll() {
    elValidateBtn.disabled = true;

    const missing = await sendMessage({ type: 'GET_MISSING' });
    if (!missing) {
      showNotification('Validation failed', 'error');
      elValidateBtn.disabled = false;
      return;
    }

    showNotification(
      `Expected: ${missing.total} | Generated: ${missing.generated} | Missing: ${missing.missing}`,
      missing.missing === 0 ? 'success' : 'info'
    );

    elValidateBtn.disabled = false;
  }

  // ============================================================================
  // MERGE FILE
  // ============================================================================

  async function handleMergeFile(e) {
    const files = Array.from(e.target.files);
    if (!files || files.length === 0) return;

    let totalAdded = 0;
    let totalSkipped = 0;
    let errors = 0;

    for (const file of files) {
      try {
        const text = await file.text();
        const data = JSON.parse(text);

        const result = await sendMessage({ type: 'MERGE_FROM_FILE', data });

        if (!result.error) {
          totalAdded += (result.added ? result.added.length : 0);
          totalSkipped += (result.skipped ? result.skipped.length : 0);

          // Also append to rawAnswers (Stage 1 pool)
          const answersToRaw = data.answers || [];
          if (answersToRaw.length > 0) {
            await sendMessage({ type: 'APPEND_RAW_ANSWERS', answers: answersToRaw });
          }
        } else {
          errors++;
        }
      } catch (error) {
        errors++;
      }
    }

    showNotification(
      `Merged ${files.length} file(s): +${totalAdded} new, ${totalSkipped} duplicates skipped!`,
      errors > 0 ? 'warning' : 'success'
    );
    await refreshDashboard();
    e.target.value = '';
  }

  // ============================================================================
  // SEARCH
  // ============================================================================

  async function handleSearch() {
    const query = elSearchInput.value.trim();
    if (query.length < 2) {
      elSearchResults.classList.remove('visible');
      return;
    }

    const result = await sendMessage({ type: 'SEARCH', query });
    if (!result || !result.results || result.results.length === 0) {
      elSearchResults.innerHTML = '<div class="search-result-item"><span class="search-result-id">No results</span></div>';
      elSearchResults.classList.add('visible');
      return;
    }

    elSearchResults.innerHTML = result.results.map(r => `
      <div class="search-result-item" data-slide="${r.primary_slide_id}" data-qid="${r.question_id}">
        <div>
          <div class="search-result-id">${r.question_id}</div>
          <div class="search-result-slide">${r.primary_slide_id}</div>
        </div>
        <span class="search-result-status ${r.isGenerated ? 'generated' : 'pending'}">
          ${r.isGenerated ? '✓ Done' : '⏳ Pending'}
        </span>
      </div>
    `).join('');

    // Add click handlers
    elSearchResults.querySelectorAll('.search-result-item[data-slide]').forEach(item => {
      item.addEventListener('click', async () => {
        await sendMessage({
          type: 'JUMP_TO_SLIDE',
          slideId: item.dataset.slide,
          questionIndex: 0
        });
        elSearchResults.classList.remove('visible');
        elSearchInput.value = '';
        await refreshDashboard();
        showNotification(`Jumped to ${item.dataset.slide}`, 'info');
      });
    });

    elSearchResults.classList.add('visible');
  }

  // ============================================================================
  // SLIDE LIST
  // ============================================================================

  async function loadSlideList() {
    const result = await sendMessage({ type: 'GET_SLIDES' });
    if (!result || !result.slides) return;

    const stateResult = await sendMessage({ type: 'GET_STATE' });
    const currentSlide = stateResult?.state?.currentSlide;

    elSlideList.innerHTML = result.slides.map(s => {
      const pct = s.questionCount > 0 ? Math.round((s.generatedCount / s.questionCount) * 100) : 0;
      const isActive = s.id === currentSlide;
      const name = s.id.replace('SLIDE_', '').replace(/_/g, ' ');

      return `
        <div class="slide-item ${isActive ? 'active' : ''}" data-slide="${s.id}">
          <span class="slide-item-name">${name}</span>
          <div class="slide-item-progress">
            <span class="slide-item-count">${s.generatedCount}/${s.questionCount}</span>
            <div class="slide-item-bar">
              <div class="slide-item-bar-fill" style="width: ${pct}%"></div>
            </div>
          </div>
        </div>
      `;
    }).join('');

    // Click to jump
    elSlideList.querySelectorAll('.slide-item').forEach(item => {
      item.addEventListener('click', async () => {
        await sendMessage({ type: 'JUMP_TO_SLIDE', slideId: item.dataset.slide });
        await refreshDashboard();
        await loadSlideList();
        showNotification(`Jumped to ${item.dataset.slide}`, 'info');
      });
    });
  }

  // ============================================================================
  // MISSING DATA
  // ============================================================================

  async function loadMissingData() {
    const result = await sendMessage({ type: 'GET_MISSING' });
    if (!result) return;

    // Summary
    elMissingSummary.innerHTML = `
      <div class="stat-card">
        <div class="stat-value">${result.total}</div>
        <div class="stat-label">Expected</div>
      </div>
      <div class="stat-card">
        <div class="stat-value">${result.generated}</div>
        <div class="stat-label">Generated</div>
      </div>
      <div class="stat-card">
        <div class="stat-value">${result.missing}</div>
        <div class="stat-label">Missing</div>
      </div>
    `;

    // Per-slide breakdown
    if (!result.perSlide) return;

    const slides = Object.entries(result.perSlide)
      .sort(([a], [b]) => {
        const numA = parseInt(a.match(/SLIDE_(\d+)/)?.[1] || '0');
        const numB = parseInt(b.match(/SLIDE_(\d+)/)?.[1] || '0');
        return numA - numB;
      });

    elMissingList.innerHTML = slides.map(([slideId, data]) => {
      const name = slideId.replace('SLIDE_', '').replace(/_/g, ' ');
      const isComplete = data.missing === 0;

      return `
        <div class="missing-slide">
          <div class="missing-slide-header" data-slide="${slideId}">
            <span>${name}</span>
            <span class="missing-slide-count ${isComplete ? 'complete' : ''}">${data.generated}/${data.expected}</span>
          </div>
          <div class="missing-slide-body" id="missing-${slideId}">
            ${data.missingIds.length > 0
          ? data.missingIds.map(id => `<span class="missing-id">${id}</span>`).join('')
          : '<span style="color: var(--accent-success); font-size: 12px;">✓ All generated</span>'
        }
            ${data.missingIds.length > 0 ? `
              <div class="missing-actions">
                <button class="btn btn-sm btn-primary generate-missing-btn" data-slide="${slideId}" data-ids='${JSON.stringify(data.missingIds)}'>
                  Generate ${data.missingIds.length} Missing
                </button>
              </div>
            ` : ''}
          </div>
        </div>
      `;
    }).join('');

    // Toggle expand
    elMissingList.querySelectorAll('.missing-slide-header').forEach(header => {
      header.addEventListener('click', () => {
        const body = $(`#missing-${header.dataset.slide}`);
        body.classList.toggle('expanded');
      });
    });

    // Generate missing buttons
    elMissingList.querySelectorAll('.generate-missing-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const slideId = btn.dataset.slide;
        const missingIds = JSON.parse(btn.dataset.ids);

        const result = await sendMessage({
          type: 'GENERATE_MISSING_PROMPT',
          slideId,
          missingIds
        });

        if (result && result.success) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (tab && (tab.url?.includes('chatgpt.com') || tab.url?.includes('chat.openai.com'))) {
            await chrome.tabs.sendMessage(tab.id, {
              type: 'INJECT_PROMPT',
              prompt: result.prompt
            });
            showNotification(`Missing prompt sent for ${slideId}`, 'success');
          } else {
            await navigator.clipboard.writeText(result.prompt);
            showNotification(`Missing prompt copied. Paste into ChatGPT.`, 'info');
          }
        } else {
          showNotification(result?.error || 'Failed to generate missing prompt', 'error');
        }
      });
    });
  }

  // ============================================================================
  // LOGS
  // ============================================================================

  async function loadLogs() {
    const filter = {};
    const filterValue = elLogFilter.value;
    if (filterValue) filter.result = filterValue;

    const result = await sendMessage({ type: 'GET_LOGS', filter });
    if (!result || !result.logs) return;

    if (result.logs.length === 0) {
      elLogList.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">📝</div>
          <div class="empty-state-text">No log entries yet</div>
        </div>
      `;
      return;
    }

    elLogList.innerHTML = result.logs.map(log => {
      const time = new Date(log.timestamp);
      const timeStr = time.toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit' });

      return `
        <div class="log-entry">
          <span class="log-time">${timeStr}</span>
          <span class="log-action ${log.result}">${log.action}</span>
          <span class="log-qid">${log.questionId || '—'}</span>
        </div>
      `;
    }).join('');
  }

  // ============================================================================
  // SETTINGS
  // ============================================================================

  async function loadSettings() {
    const result = await sendMessage({ type: 'GET_AUTOPILOT_CONFIG' });
    if (!result || !result.config) return;

    const c = result.config;
    const delaySec = Math.round(c.delayBetweenQuestions / 1000);
    elSettingsDelay.value = delaySec;
    elSettingsDelayValue.textContent = delaySec + 's';
    elDelaySlider.value = delaySec;
    elDelayValue.textContent = delaySec;
    elSettingsRetries.value = c.maxRetries;
    elSettingsTimeout.value = Math.round(c.responseTimeout / 1000);
  }

  async function handleSaveSettings() {
    const config = {
      delayBetweenQuestions: parseInt(elSettingsDelay.value) * 1000,
      maxRetries: parseInt(elSettingsRetries.value),
      responseTimeout: parseInt(elSettingsTimeout.value) * 1000
    };

    await sendMessage({ type: 'SET_AUTOPILOT_CONFIG', config });
    showNotification('Settings saved', 'success');
  }

  // ============================================================================
  // IMPORT
  // ============================================================================

  async function handleImport() {
    const file = elImportFileInput.files[0];
    if (!file) {
      showNotification('Please select a file first', 'warning');
      return;
    }

    try {
      const text = await file.text();
      const data = JSON.parse(text);

      const result = await sendMessage({ type: 'IMPORT_MASTER', data });

      if (result.success) {
        showNotification(`Imported ${result.count} answers`, 'success');
        await refreshDashboard();
      } else {
        showNotification(`Import failed: ${result.error}`, 'error');
      }
    } catch (error) {
      showNotification(`Invalid JSON: ${error.message}`, 'error');
    }
  }

  // ============================================================================
  // BACKGROUND MESSAGES
  // ============================================================================

  function handleBackgroundMessage(message) {
    switch (message.type) {
      case 'STATE_CHANGED':
        refreshDashboard();
        break;

      case 'AUTOPILOT_STATUS':
        elAutopilotMessage.textContent = message.status;
        break;

      case 'PIPELINE_STAGE':
        updatePipelineIndicator(message.stage, message.question);
        if (message.rawCount !== undefined && elRawCaptured) {
          elRawCaptured.textContent = message.rawCount;
        }
        break;

      case 'QUESTION_PROCESSED':
        // Auto-update jump-to input to next question index (1-based)
        if (elJumpQuestionInput) {
          elJumpQuestionInput.value = message.newIndex + 1;
          updateJumpQuestionDisplay();
        }
        if (elRawCaptured && message.rawCount !== undefined) {
          elRawCaptured.textContent = message.rawCount;
        }
        break;

      case 'CONSOLIDATED':
        refreshDashboard();
        break;

      case 'AUTOPILOT_PROGRESS':
        refreshDashboard();
        break;

      case 'AUTOPILOT_STOPPED':
        isAutoPilotRunning = false;
        updateAutoPilotUI();
        // Reset pipeline indicator
        if (elPipelineStages) elPipelineStages.style.display = 'none';
        refreshDashboard();
        break;

      case 'AUTOPILOT_COMPLETE':
        isAutoPilotRunning = false;
        updateAutoPilotUI();
        if (elPipelineStages) elPipelineStages.style.display = 'none';
        showNotification('🎉 AutoPilot complete! All questions generated!', 'success');
        refreshDashboard();
        break;

      case 'AUTOPILOT_ERROR':
        isAutoPilotRunning = false;
        updateAutoPilotUI();
        if (elPipelineStages) elPipelineStages.style.display = 'none';
        showNotification(`AutoPilot error: ${message.error}`, 'error');
        refreshDashboard();
        break;
    }
  }

  /**
   * Update live pipeline stage indicator
   */
  function updatePipelineIndicator(stage, question) {
    if (!elPipelineStages) return;
    elPipelineStages.style.display = 'flex';

    // Reset all steps
    PIPELINE_STEPS.forEach(s => {
      const el = $(`#pipe-${s}`);
      if (el) el.className = 'pipe-step';
    });

    // Mark completed steps and current step
    const idx = PIPELINE_STEPS.indexOf(stage);
    PIPELINE_STEPS.forEach((s, i) => {
      const el = $(`#pipe-${s}`);
      if (!el) return;
      if (i < idx) el.className = 'pipe-step pipe-done';
      else if (i === idx) el.className = 'pipe-step pipe-active';
    });

    if (elPipelineQuestion && question) {
      elPipelineQuestion.textContent = question;
    }
  }

  // ============================================================================
  // NOTIFICATIONS
  // ============================================================================

  let notificationTimer = null;

  function showNotification(text, type = 'info') {
    elNotificationText.textContent = text;
    elNotification.className = `notification ${type}`;
    elNotification.style.display = 'flex';

    if (notificationTimer) clearTimeout(notificationTimer);
    notificationTimer = setTimeout(() => {
      elNotification.style.display = 'none';
    }, 5000);
  }

  // ============================================================================
  // INIT
  // ============================================================================

  document.addEventListener('DOMContentLoaded', init);

})();

/**
 * @file downloadManager.js
 * @description Handles file downloads via the chrome.downloads API.
 *   Creates Blob URLs for master JSON, numbered backups, per-slide slices,
 *   logs, progress snapshots, and auto-backups. Exposes a global
 *   `DownloadManager` object.
 */

(function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /*  Internal state                                                     */
  /* ------------------------------------------------------------------ */

  /** @type {number} Incrementing backup counter */
  let _backupCounter = 0;

  /** @type {number} Answer count at the time of the last auto-backup */
  let _lastAutoBackupCount = 0;

  /* ------------------------------------------------------------------ */
  /*  Storage keys                                                       */
  /* ------------------------------------------------------------------ */

  const STORAGE_KEY_BACKUP_COUNTER = 'downloadManager_backupCounter';
  const STORAGE_KEY_LAST_AUTOBACKUP = 'downloadManager_lastAutoBackupCount';

  /* ------------------------------------------------------------------ */
  /*  Helpers                                                            */
  /* ------------------------------------------------------------------ */

  /**
   * Persist the current backup counter to chrome.storage.local.
   *
   * @returns {Promise<void>}
   */
  async function _saveBackupCounter() {
    try {
      await chrome.storage.local.set({
        [STORAGE_KEY_BACKUP_COUNTER]: _backupCounter,
        [STORAGE_KEY_LAST_AUTOBACKUP]: _lastAutoBackupCount
      });
    } catch (err) {
      console.error('[DownloadManager] Failed to save backup counter:', err);
    }
  }

  /**
   * Create a Blob, generate an Object URL, trigger a download via
   * chrome.downloads.download(), and revoke the URL when the download
   * finishes or after a safety timeout.
   *
   * @param {string} jsonString – the JSON content to download
   * @param {string} filename   – the suggested filename
   * @returns {Promise<number>} the chrome download id
   */
  async function _triggerDownload(jsonString, filename) {
    const blob = new Blob([jsonString], { type: 'application/json' });
    const url = URL.createObjectURL(blob);

    try {
      const downloadId = await chrome.downloads.download({
        url,
        filename,
        saveAs: false,
        conflictAction: 'uniquify'
      });

      // Revoke the object URL after a generous timeout to ensure the
      // browser has finished reading it.
      setTimeout(() => URL.revokeObjectURL(url), 60_000);

      return downloadId;
    } catch (err) {
      URL.revokeObjectURL(url);
      console.error('[DownloadManager] Download failed:', err);
      throw err;
    }
  }

  /**
   * Format data as a pretty-printed JSON string.
   *
   * @param {*} data
   * @returns {string}
   */
  function _toJSON(data) {
    return JSON.stringify(data, null, 2);
  }

  /* ------------------------------------------------------------------ */
  /*  Public API                                                         */
  /* ------------------------------------------------------------------ */

  /**
   * Initialise the download manager by loading the persisted backup
   * counter from chrome.storage.local.
   *
   * @returns {Promise<void>}
   */
  async function init() {
    try {
      const result = await chrome.storage.local.get([
        STORAGE_KEY_BACKUP_COUNTER,
        STORAGE_KEY_LAST_AUTOBACKUP
      ]);
      _backupCounter = result[STORAGE_KEY_BACKUP_COUNTER] || 0;
      _lastAutoBackupCount = result[STORAGE_KEY_LAST_AUTOBACKUP] || 0;
    } catch (err) {
      console.error('[DownloadManager] Failed to load backup counter:', err);
      _backupCounter = 0;
      _lastAutoBackupCount = 0;
    }
  }

  /**
   * Download the master answers as `GPTResponsesSlides.json`.
   *
   * @param {{ answers: Object[] }} masterData
   * @returns {Promise<number>} chrome download id
   */
  async function downloadMaster(masterData) {
    return _triggerDownload(_toJSON(masterData), 'GPTResponsesSlides.json');
  }

  /**
   * Download a numbered backup of the master answers.
   * Filename format: `Backup_001_GPTResponsesSlides.json`
   *
   * @param {{ answers: Object[] }} masterData
   * @returns {Promise<number>} chrome download id
   */
  async function downloadBackup(masterData) {
    _backupCounter++;
    const padded = String(_backupCounter).padStart(3, '0');
    const filename = `Backup_${padded}_GPTResponsesSlides.json`;
    await _saveBackupCounter();
    return _triggerDownload(_toJSON(masterData), filename);
  }

  /**
   * Download answers for a specific slide as `SLIDE_XX_answers.json`.
   *
   * @param {Object[]} answers – the answer objects for this slide
   * @param {string}   slideId – the slide identifier (used in filename)
   * @returns {Promise<number>} chrome download id
   */
  async function downloadSlice(answers, slideId) {
    const safeSlideId = String(slideId).replace(/[^a-zA-Z0-9_-]/g, '_');
    const filename = `SLIDE_${safeSlideId}_answers.json`;
    return _triggerDownload(_toJSON({ answers }), filename);
  }

  /**
   * Download log data as `InterviewGenerator_Logs.json`.
   *
   * @param {*} logsData – the logs payload
   * @returns {Promise<number>} chrome download id
   */
  async function downloadLogs(logsData) {
    return _triggerDownload(_toJSON(logsData), 'InterviewGenerator_Logs.json');
  }

  /**
   * Download progress data as `progress.json`.
   *
   * @param {*} progressData – the progress payload
   * @returns {Promise<number>} chrome download id
   */
  async function downloadProgress(progressData) {
    return _triggerDownload(_toJSON(progressData), 'progress.json');
  }

  /**
   * Return the current backup counter.
   *
   * @returns {number}
   */
  function getBackupCount() {
    return _backupCounter;
  }

  /**
   * Automatically create a backup if enough new answers have been added
   * since the last auto-backup.
   *
   * @param {{ answers: Object[] }} masterData
   * @param {number} [interval=10] – number of new answers to trigger a backup
   * @returns {Promise<{ backed_up: boolean, downloadId?: number }>}
   */
  async function autoBackup(masterData, interval = 10) {
    const currentCount = masterData && Array.isArray(masterData.answers)
      ? masterData.answers.length
      : 0;

    const delta = currentCount - _lastAutoBackupCount;

    if (delta >= interval) {
      const downloadId = await downloadBackup(masterData);
      _lastAutoBackupCount = currentCount;
      await _saveBackupCounter();
      return { backed_up: true, downloadId };
    }

    return { backed_up: false };
  }

  /* ------------------------------------------------------------------ */
  /*  Expose as global                                                   */
  /* ------------------------------------------------------------------ */

  window.DownloadManager = Object.freeze({
    init,
    downloadMaster,
    downloadBackup,
    downloadSlice,
    downloadLogs,
    downloadProgress,
    getBackupCount,
    autoBackup
  });
})();

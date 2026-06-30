/**
 * @file logger.js
 * @description Logging module for the Answer Extension.
 *   Stores log entries (ring buffer, max 1000) in chrome.storage.local.
 *   Newest entries are prepended so index 0 is always the most recent.
 *
 * @usage Exposes `window.Logger` — call `Logger.init()` first.
 */

(function () {
  'use strict';

  /** Storage key used in chrome.storage.local */
  const STORAGE_KEY = 'answerExtLogs';

  /** Maximum number of log entries to retain. */
  const MAX_ENTRIES = 1000;

  /**
   * Valid action types for a log entry.
   * @typedef {'GENERATE'|'DUPLICATE'|'VALIDATE'|'MERGE'|'ERROR'|'BACKUP'|'DOWNLOAD'|'AUTOPILOT'} LogAction
   */

  /**
   * Valid result types for a log entry.
   * @typedef {'SUCCESS'|'SKIPPED'|'FAILED'} LogResult
   */

  /**
   * @typedef {Object} LogEntry
   * @property {string}    timestamp  - ISO-8601 timestamp
   * @property {LogAction} action
   * @property {string}    questionId - e.g. "Q_SQL_INDEX"
   * @property {LogResult} result
   * @property {Object}    details    - arbitrary key/value bag
   */

  /** @type {LogEntry[]} */
  let _logs = [];

  /* ------------------------------------------------------------------ */
  /*  Internal helpers                                                    */
  /* ------------------------------------------------------------------ */

  /**
   * Persist the current in-memory log array to chrome.storage.local.
   * @returns {Promise<void>}
   */
  async function _persist() {
    try {
      await chrome.storage.local.set({ [STORAGE_KEY]: _logs });
    } catch (err) {
      console.error('[Logger] Failed to persist logs:', err);
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Public API                                                          */
  /* ------------------------------------------------------------------ */

  /**
   * Initialise the logger.
   * Loads persisted logs from chrome.storage.local; starts empty if nothing
   * is stored yet.
   *
   * @returns {Promise<void>}
   */
  async function init() {
    try {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      if (Array.isArray(stored[STORAGE_KEY])) {
        _logs = stored[STORAGE_KEY];
      } else {
        _logs = [];
      }
    } catch (err) {
      console.error('[Logger] init failed, starting with empty logs:', err);
      _logs = [];
    }
  }

  /**
   * Create a new log entry.
   * The entry is prepended (newest first). When the buffer exceeds
   * {@link MAX_ENTRIES}, the oldest entries are dropped.
   *
   * @param {LogAction} action     - What happened.
   * @param {string}    questionId - The question this relates to (may be empty).
   * @param {LogResult} result     - Outcome of the action.
   * @param {Object}    [details]  - Optional extra context (slide id, error msg, …).
   * @returns {Promise<LogEntry>} The newly created entry.
   */
  async function log(action, questionId, result, details = {}) {
    /** @type {LogEntry} */
    const entry = {
      timestamp: new Date().toISOString(),
      action: action || 'ERROR',
      questionId: questionId || '',
      result: result || 'FAILED',
      details: details && typeof details === 'object' ? { ...details } : {},
    };

    // Prepend (newest first).
    _logs.unshift(entry);

    // Enforce ring-buffer limit — drop oldest (tail).
    if (_logs.length > MAX_ENTRIES) {
      _logs = _logs.slice(0, MAX_ENTRIES);
    }

    await _persist();
    return { ...entry };
  }

  /**
   * Retrieve log entries, optionally filtered.
   *
   * @param {Object}    [filter]
   * @param {LogAction} [filter.action]     - Only entries with this action.
   * @param {LogResult} [filter.result]     - Only entries with this result.
   * @param {string}    [filter.questionId] - Only entries for this question.
   * @param {number}    [filter.limit]      - Max entries to return (default 50).
   * @returns {LogEntry[]}
   */
  function getLogs(filter = {}) {
    const { action, result, questionId, limit = 50 } = filter;

    let filtered = _logs;

    if (action) {
      filtered = filtered.filter((e) => e.action === action);
    }
    if (result) {
      filtered = filtered.filter((e) => e.result === result);
    }
    if (questionId) {
      filtered = filtered.filter((e) => e.questionId === questionId);
    }

    // Return copies so callers can't mutate internal data.
    return filtered.slice(0, limit).map((e) => ({ ...e }));
  }

  /**
   * Remove all log entries and persist the empty state.
   * @returns {Promise<void>}
   */
  async function clearLogs() {
    _logs = [];
    await _persist();
  }

  /**
   * Export the full log array as a formatted JSON string.
   * @returns {string}
   */
  function exportLogs() {
    return JSON.stringify(_logs, null, 2);
  }

  /**
   * Compute aggregate statistics across all stored log entries.
   *
   * @returns {{
   *   totalSuccess: number,
   *   totalSkipped: number,
   *   totalFailed: number,
   *   lastAction: LogEntry | null
   * }}
   */
  function getStats() {
    let totalSuccess = 0;
    let totalSkipped = 0;
    let totalFailed = 0;

    for (const entry of _logs) {
      switch (entry.result) {
        case 'SUCCESS':
          totalSuccess++;
          break;
        case 'SKIPPED':
          totalSkipped++;
          break;
        case 'FAILED':
          totalFailed++;
          break;
        // Unknown results are counted nowhere.
      }
    }

    return {
      totalSuccess,
      totalSkipped,
      totalFailed,
      lastAction: _logs.length > 0 ? { ..._logs[0] } : null,
    };
  }

  /* ------------------------------------------------------------------ */
  /*  Expose on window                                                    */
  /* ------------------------------------------------------------------ */

  window.Logger = {
    init,
    log,
    getLogs,
    clearLogs,
    exportLogs,
    getStats,
  };
})();

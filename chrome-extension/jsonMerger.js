/**
 * @file jsonMerger.js
 * @description Merges validated answers into the master file stored in
 *   chrome.storage.local. Handles deduplication, per-slide retrieval,
 *   removal, export, and a two-step clear-with-confirmation pattern.
 *   Exposes a global `JsonMerger` object.
 */

(function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /*  Internal state                                                     */
  /* ------------------------------------------------------------------ */

  /** @type {{ answers: Object[] }} */
  let _master = { answers: [] };

  /** @type {string|null} Token for two-step clear confirmation */
  let _clearToken = null;

  /* ------------------------------------------------------------------ */
  /*  Storage helpers                                                    */
  /* ------------------------------------------------------------------ */

  /**
   * Persist the current master data to chrome.storage.local.
   *
   * @returns {Promise<void>}
   */
  async function _saveMaster() {
    try {
      await chrome.storage.local.set({ masterAnswers: _master });
    } catch (err) {
      console.error('[JsonMerger] Failed to save master data:', err);
      throw err;
    }
  }

  /**
   * Load master data from chrome.storage.local.
   *
   * @returns {Promise<void>}
   */
  async function _loadMaster() {
    try {
      const result = await chrome.storage.local.get('masterAnswers');
      if (result.masterAnswers && Array.isArray(result.masterAnswers.answers)) {
        _master = result.masterAnswers;
      } else {
        _master = { answers: [] };
      }
    } catch (err) {
      console.error('[JsonMerger] Failed to load master data:', err);
      _master = { answers: [] };
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Public API                                                         */
  /* ------------------------------------------------------------------ */

  /**
   * Initialise the merger by loading current master data from storage.
   *
   * @returns {Promise<void>}
   */
  async function init() {
    await _loadMaster();
  }

  /**
   * Return the current master data object.
   *
   * @returns {{ answers: Object[] }}
   */
  function getMasterData() {
    return _master;
  }

  /**
   * Return a Set of all question_ids currently in the master.
   *
   * @returns {Set<string>}
   */
  function getExistingIds() {
    const ids = new Set();
    for (const a of _master.answers) {
      if (a.question_id) ids.add(a.question_id);
    }
    return ids;
  }

  /**
   * @typedef {Object} MergeResult
   * @property {string[]} added   – question_ids that were appended
   * @property {string[]} skipped – question_ids skipped (duplicates)
   * @property {{ before: number, after: number, delta: number }} stats
   */

  /**
   * Merge an array of new answer objects into the master.
   * Duplicates (by question_id) are skipped.
   *
   * @param {Object[]} newAnswers – validated answer objects
   * @returns {Promise<MergeResult>}
   */
  async function merge(newAnswers) {
    const before = _master.answers.length;
    const existingIds = getExistingIds();
    const added = [];
    const skipped = [];

    for (const answer of newAnswers) {
      const qid = answer.question_id;
      if (!qid || existingIds.has(qid)) {
        skipped.push(qid || '(no id)');
        continue;
      }
      _master.answers.push(answer);
      existingIds.add(qid);
      added.push(qid);
    }

    await _saveMaster();

    const after = _master.answers.length;
    return {
      added,
      skipped,
      stats: { before, after, delta: after - before }
    };
  }

  /**
   * Merge another master data object (e.g. from a second chat session).
   * Same deduplication logic as `merge()`.
   *
   * @param {{ answers: Object[] }} otherMasterData
   * @returns {Promise<MergeResult>}
   */
  async function mergeFromFile(otherMasterData) {
    if (!otherMasterData || !Array.isArray(otherMasterData.answers)) {
      return {
        added: [],
        skipped: [],
        stats: { before: _master.answers.length, after: _master.answers.length, delta: 0 }
      };
    }
    return merge(otherMasterData.answers);
  }

  /**
   * Remove an answer from the master by question_id.
   *
   * @param {string} questionId
   * @returns {Promise<boolean>} true if an answer was removed
   */
  async function removeAnswer(questionId) {
    const idx = _master.answers.findIndex((a) => a.question_id === questionId);
    if (idx === -1) return false;
    _master.answers.splice(idx, 1);
    await _saveMaster();
    return true;
  }

  /**
   * Export the master data as a formatted JSON string.
   *
   * @returns {string}
   */
  function exportMaster() {
    return JSON.stringify(_master, null, 2);
  }

  /**
   * Return the total number of answers in the master.
   *
   * @returns {number}
   */
  function getAnswerCount() {
    return _master.answers.length;
  }

  /**
   * Retrieve all answers belonging to a specific slide.
   *
   * @param {string}   slideId       – the slide identifier to filter by
   * @param {Object[]} allQuestions   – full array of question objects
   *                                    (each with `question_id` and `slide_id`)
   * @returns {Object[]} matching answer objects
   */
  function getAnswersBySlide(slideId, allQuestions) {
    // Build a set of question_ids that belong to this slide
    const slideQids = new Set();
    for (const q of allQuestions) {
      if (q.slide_id === slideId) {
        slideQids.add(q.question_id);
      }
    }

    return _master.answers.filter((a) => slideQids.has(a.question_id));
  }

  /**
   * Begin the two-step clear process. Returns a random token that must
   * be passed to `confirmClear()` to actually wipe the master.
   *
   * @returns {string} confirmation token
   */
  function clearMaster() {
    _clearToken = crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return _clearToken;
  }

  /**
   * Confirm and execute the master clear.
   *
   * @param {string} token – the token returned by `clearMaster()`
   * @returns {Promise<boolean>} true if cleared successfully
   */
  async function confirmClear(token) {
    if (!_clearToken || token !== _clearToken) {
      console.warn('[JsonMerger] Invalid or expired clear token.');
      return false;
    }
    _clearToken = null;
    _master = { answers: [] };
    await _saveMaster();
    return true;
  }

  /* ------------------------------------------------------------------ */
  /*  Expose as global                                                   */
  /* ------------------------------------------------------------------ */

  window.JsonMerger = Object.freeze({
    init,
    getMasterData,
    getExistingIds,
    merge,
    mergeFromFile,
    removeAnswer,
    exportMaster,
    getAnswerCount,
    getAnswersBySlide,
    clearMaster,
    confirmClear
  });
})();

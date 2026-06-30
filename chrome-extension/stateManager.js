/**
 * @file stateManager.js
 * @description State management module for the Answer Extension.
 *   Persists state to chrome.storage.local and broadcasts changes
 *   via chrome.runtime.sendMessage.
 *
 * @usage Exposes `window.StateManager` — call `StateManager.init()` first.
 */

(function () {
  'use strict';

  /** Storage key used in chrome.storage.local */
  const STORAGE_KEY = 'answerExtState';

  /**
   * Default state shape — used on first launch or after a reset.
   * @returns {StateShape}
   */
  function getDefaults() {
    return {
      currentSlide: 'SLIDE_01_CSHARP_FUNDAMENTALS',
      currentQuestionIndex: 0,
      totalGenerated: 0,
      duplicatesSkipped: 0,
      isRunning: false,
      lastUpdated: new Date().toISOString(),
      batchSize: 1,
    };
  }

  /**
   * @typedef {Object} StateShape
   * @property {string}  currentSlide       - e.g. "SLIDE_01_CSHARP_FUNDAMENTALS"
   * @property {number}  currentQuestionIndex
   * @property {number}  totalGenerated
   * @property {number}  duplicatesSkipped
   * @property {boolean} isRunning
   * @property {string}  lastUpdated        - ISO-8601 timestamp
   * @property {number}  batchSize
   */

  /** @type {StateShape} */
  let _state = getDefaults();

  /* ------------------------------------------------------------------ */
  /*  Internal helpers                                                    */
  /* ------------------------------------------------------------------ */

  /**
   * Persist the current in-memory state to chrome.storage.local.
   * @returns {Promise<void>}
   */
  async function _persist() {
    try {
      await chrome.storage.local.set({ [STORAGE_KEY]: _state });
    } catch (err) {
      console.error('[StateManager] Failed to persist state:', err);
    }
  }

  /**
   * Broadcast a STATE_CHANGED message to all extension contexts.
   * Failures are silently swallowed (e.g. no listeners).
   */
  function _broadcast() {
    try {
      chrome.runtime.sendMessage({
        type: 'STATE_CHANGED',
        state: { ..._state },
      });
    } catch (err) {
      // No listener on the other end — safe to ignore.
      console.warn('[StateManager] Broadcast failed (no listener?):', err.message);
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Public API                                                          */
  /* ------------------------------------------------------------------ */

  /**
   * Initialise the state manager.
   * Loads persisted state from chrome.storage.local; falls back to defaults
   * if nothing is stored yet.
   *
   * @returns {Promise<StateShape>} The loaded (or default) state.
   */
  async function init() {
    try {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      if (stored[STORAGE_KEY] && typeof stored[STORAGE_KEY] === 'object') {
        // Merge with defaults so any newly-added keys get their default value.
        _state = { ...getDefaults(), ...stored[STORAGE_KEY] };
      } else {
        _state = getDefaults();
        await _persist();
      }
    } catch (err) {
      console.error('[StateManager] init failed, using defaults:', err);
      _state = getDefaults();
    }
    return { ..._state };
  }

  /**
   * Returns a shallow copy of the current state.
   * @returns {StateShape}
   */
  function getState() {
    return { ..._state };
  }

  /**
   * Merge a partial update into the current state, persist and broadcast.
   *
   * @param {Partial<StateShape>} partial - Fields to update.
   * @returns {Promise<StateShape>} The updated state.
   */
  async function setState(partial) {
    if (!partial || typeof partial !== 'object') {
      throw new Error('[StateManager] setState requires a non-null object');
    }
    _state = { ..._state, ...partial, lastUpdated: new Date().toISOString() };
    await _persist();
    _broadcast();
    return { ..._state };
  }

  /**
   * Advance to the next question (or the next slide if the current slide is
   * exhausted).
   *
   * @param {Map<string, Array>} slideQuestions
   *   Ordered Map where keys are slide IDs (e.g. "SLIDE_01_CSHARP_FUNDAMENTALS")
   *   and values are arrays of question objects belonging to that slide.
   * @returns {Promise<StateShape>} The updated state.
   * @throws {Error} If the current slide is not found in the map.
   */
  async function advanceToNextQuestion(slideQuestions) {
    if (!(slideQuestions instanceof Map) || slideQuestions.size === 0) {
      throw new Error('[StateManager] advanceToNextQuestion requires a non-empty Map');
    }

    const slideIds = [...slideQuestions.keys()];
    const currentIdx = slideIds.indexOf(_state.currentSlide);

    if (currentIdx === -1) {
      throw new Error(
        `[StateManager] Current slide "${_state.currentSlide}" not found in slideQuestions map`
      );
    }

    const currentSlideQuestions = slideQuestions.get(_state.currentSlide) || [];
    const nextQuestionIndex = _state.currentQuestionIndex + 1;

    if (nextQuestionIndex < currentSlideQuestions.length) {
      // Still questions left in the current slide.
      return setState({ currentQuestionIndex: nextQuestionIndex });
    }

    // Current slide exhausted — move to the next slide.
    const nextSlideIdx = currentIdx + 1;
    if (nextSlideIdx < slideIds.length) {
      return setState({
        currentSlide: slideIds[nextSlideIdx],
        currentQuestionIndex: 0,
      });
    }

    // All slides exhausted — stay on the last question, mark not running.
    return setState({
      currentQuestionIndex: currentSlideQuestions.length > 0
        ? currentSlideQuestions.length - 1
        : 0,
      isRunning: false,
    });
  }

  /**
   * Calculate overall and per-slide progress.
   *
   * @param {Map<string, Array>} slideQuestions
   *   Ordered Map of slideId → question[].
   * @returns {{
   *   completed: number,
   *   total: number,
   *   percentage: number,
   *   currentSlideId: string,
   *   currentSlideCompleted: number,
   *   currentSlideTotal: number,
   *   remainingInSlide: number
   * }}
   */
  function getProgress(slideQuestions) {
    const total = 620;
    const completed = _state.totalGenerated;
    const percentage = total > 0 ? Math.round((completed / total) * 10000) / 100 : 0;

    const currentSlideId = _state.currentSlide;
    const currentSlideQs = slideQuestions instanceof Map
      ? slideQuestions.get(currentSlideId) || []
      : [];
    const currentSlideTotal = currentSlideQs.length;
    const currentSlideCompleted = Math.min(_state.currentQuestionIndex, currentSlideTotal);
    const remainingInSlide = Math.max(currentSlideTotal - currentSlideCompleted, 0);

    return {
      completed,
      total,
      percentage,
      currentSlideId,
      currentSlideCompleted,
      currentSlideTotal,
      remainingInSlide,
    };
  }

  /**
   * Reset the state to its defaults, persist and broadcast.
   * @returns {Promise<StateShape>}
   */
  async function resetState() {
    _state = getDefaults();
    await _persist();
    _broadcast();
    return { ..._state };
  }

  /**
   * Export the current state as a JSON string (suitable for progress.json).
   * @returns {string}
   */
  function exportProgress() {
    return JSON.stringify(_state, null, 2);
  }

  /**
   * Register a listener that fires whenever the state changes in any
   * extension context.
   *
   * @param {(state: StateShape) => void} callback
   * @returns {() => void} A function that removes the listener when called.
   */
  function onStateChange(callback) {
    if (typeof callback !== 'function') {
      throw new Error('[StateManager] onStateChange requires a function');
    }

    /**
     * Internal message handler filtering for STATE_CHANGED messages.
     * @param {Object} message
     */
    function handler(message) {
      if (message && message.type === 'STATE_CHANGED' && message.state) {
        // Keep our local copy in sync as well.
        _state = { ...getDefaults(), ...message.state };
        try {
          callback({ ..._state });
        } catch (err) {
          console.error('[StateManager] onStateChange callback threw:', err);
        }
      }
    }

    chrome.runtime.onMessage.addListener(handler);

    // Return an unsubscribe function.
    return () => {
      chrome.runtime.onMessage.removeListener(handler);
    };
  }

  /* ------------------------------------------------------------------ */
  /*  Expose on window                                                    */
  /* ------------------------------------------------------------------ */

  window.StateManager = {
    init,
    getState,
    setState,
    advanceToNextQuestion,
    getProgress,
    resetState,
    exportProgress,
    onStateChange,
  };
})();

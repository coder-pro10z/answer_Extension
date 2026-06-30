/**
 * @file promptEngine.js
 * @description Prompt generation engine for the Answer Extension.
 *   Composes complete LLM prompts by combining the runtime-loaded prompt
 *   template (v2_answers_generation_prompt.md) with question metadata.
 *
 * @usage Exposes `window.PromptEngine` — call `PromptEngine.init(template, questions, schema)` first.
 */

(function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /*  Internal state                                                      */
  /* ------------------------------------------------------------------ */

  /** @type {string} Full text of v2_answers_generation_prompt.md */
  let _promptTemplate = '';

  /**
   * @typedef {Object} Question
   * @property {string} question_id
   * @property {string} domain_id
   * @property {string} difficulty
   * @property {string} question
   * @property {string} primary_slide_id
   * @property {string} category
   * @property {string} status
   * @property {string[]} tags
   * @property {string[]} related_concepts
   * @property {string[]} related_questions
   */

  /** @type {Question[]} */
  let _questions = [];

  /** @type {Object} The answer JSON schema */
  let _schema = {};

  /**
   * Cached Map of slideId → Question[].
   * Built lazily by {@link _getSlideMap}.
   * @type {Map<string, Question[]> | null}
   */
  let _slideMapCache = null;

  /* ------------------------------------------------------------------ */
  /*  Internal helpers                                                    */
  /* ------------------------------------------------------------------ */

  /**
   * Build (or return cached) ordered Map<slideId, Question[]>.
   * Slides are sorted by their numeric prefix (SLIDE_01 < SLIDE_02 …).
   *
   * @returns {Map<string, Question[]>}
   */
  function _getSlideMap() {
    if (_slideMapCache) return _slideMapCache;

    /** @type {Map<string, Question[]>} */
    const map = new Map();

    for (const q of _questions) {
      const slideId = q.primary_slide_id;
      if (!map.has(slideId)) {
        map.set(slideId, []);
      }
      map.get(slideId).push(q);
    }

    // Sort keys by the numeric portion (SLIDE_XX).
    const sortedKeys = [...map.keys()].sort((a, b) => {
      const numA = _extractSlideNumber(a);
      const numB = _extractSlideNumber(b);
      return numA - numB;
    });

    /** @type {Map<string, Question[]>} */
    const ordered = new Map();
    for (const key of sortedKeys) {
      ordered.set(key, map.get(key));
    }

    _slideMapCache = ordered;
    return _slideMapCache;
  }

  /**
   * Extract the numeric part from a slide ID like "SLIDE_16_SQL_ADVANCED".
   * Returns 0 if parsing fails.
   *
   * @param {string} slideId
   * @returns {number}
   */
  function _extractSlideNumber(slideId) {
    const match = slideId.match(/^SLIDE_(\d+)/);
    return match ? parseInt(match[1], 10) : 0;
  }

  /**
   * Format a subset of questions into the numbered block used inside prompts.
   *
   * @param {Question[]} questions
   * @returns {string}
   */
  function _formatQuestionBlock(questions) {
    return questions
      .map(
        (q, i) =>
          `Question ${i + 1}:\n- question_id: ${q.question_id}\n- question: ${q.question}`
      )
      .join('\n\n');
  }

  /**
   * Build the full prompt string from the template + question details.
   *
   * @param {string}     slideId
   * @param {Question[]} questionsSubset
   * @param {string}     [prefix]  Optional prefix inserted before the question block.
   * @returns {string}
   */
  function _buildPrompt(slideId, questionsSubset, prefix = '') {
    const questionBlock = _formatQuestionBlock(questionsSubset);
    const count = questionsSubset.length;

    const parts = [
      _promptTemplate,
      '',
      '---',
      `${prefix}Generate answers for the following questions from ${slideId}:`,
      '',
      questionBlock,
      '',
      `Output a single JSON object with an "answers" array containing exactly ${count} ${count === 1 ? 'entry' : 'entries'}, one per question above.`,
    ];

    return parts.join('\n');
  }

  /* ------------------------------------------------------------------ */
  /*  Public API                                                          */
  /* ------------------------------------------------------------------ */

  /**
   * Initialise the prompt engine.
   *
   * @param {string}     promptTemplate - Full text of v2_answers_generation_prompt.md.
   * @param {Question[]} questions      - Complete questions array.
   * @param {Object}     schema         - The answer JSON schema object.
   * @throws {Error} If any required argument is missing.
   */
  function init(promptTemplate, questions, schema) {
    if (!promptTemplate || typeof promptTemplate !== 'string') {
      throw new Error('[PromptEngine] init requires a non-empty prompt template string');
    }
    if (!Array.isArray(questions) || questions.length === 0) {
      throw new Error('[PromptEngine] init requires a non-empty questions array');
    }
    if (!schema || typeof schema !== 'object') {
      throw new Error('[PromptEngine] init requires a schema object');
    }

    _promptTemplate = promptTemplate;
    _questions = questions;
    _schema = schema;
    _slideMapCache = null; // Invalidate any cached map.
  }

  /**
   * Generate a complete prompt for a batch of questions starting from
   * `questionIndex` within the given slide.
   *
   * @param {string} slideId        - e.g. "SLIDE_16_SQL_ADVANCED"
   * @param {number} questionIndex  - Zero-based index within the slide's questions.
   * @param {number} batchSize      - How many questions to include.
   * @returns {string} The assembled prompt.
   * @throws {Error} If the slide has no questions or the index is out of range.
   */
  function generatePrompt(slideId, questionIndex, batchSize) {
    const slideQs = getSlideQuestions(slideId);
    if (slideQs.length === 0) {
      throw new Error(`[PromptEngine] No questions found for slide "${slideId}"`);
    }
    if (questionIndex < 0 || questionIndex >= slideQs.length) {
      throw new Error(
        `[PromptEngine] questionIndex ${questionIndex} out of range for slide "${slideId}" (has ${slideQs.length} questions)`
      );
    }

    const subset = slideQs.slice(questionIndex, questionIndex + batchSize);
    return _buildPrompt(slideId, subset);
  }

  /**
   * Generate a "continue" prompt — identical to {@link generatePrompt} but
   * prefixed with "Continue generating. ".
   *
   * @param {string} slideId
   * @param {number} questionIndex
   * @param {number} batchSize
   * @returns {string}
   */
  function generateContinuePrompt(slideId, questionIndex, batchSize) {
    const slideQs = getSlideQuestions(slideId);
    if (slideQs.length === 0) {
      throw new Error(`[PromptEngine] No questions found for slide "${slideId}"`);
    }
    if (questionIndex < 0 || questionIndex >= slideQs.length) {
      throw new Error(
        `[PromptEngine] questionIndex ${questionIndex} out of range for slide "${slideId}" (has ${slideQs.length} questions)`
      );
    }

    const subset = slideQs.slice(questionIndex, questionIndex + batchSize);
    return _buildPrompt(slideId, subset, 'Continue generating. ');
  }

  /**
   * Generate a prompt targeting specific missing question IDs within a slide.
   *
   * @param {string}   slideId            - The slide these questions belong to.
   * @param {string[]} missingQuestionIds - Array of question_id values to look up.
   * @returns {string} The assembled prompt.
   * @throws {Error} If any of the IDs cannot be found in the questions array.
   */
  function generateMissingPrompt(slideId, missingQuestionIds) {
    if (!Array.isArray(missingQuestionIds) || missingQuestionIds.length === 0) {
      throw new Error('[PromptEngine] generateMissingPrompt requires a non-empty array of question IDs');
    }

    /** @type {Question[]} */
    const found = [];
    const notFound = [];

    for (const id of missingQuestionIds) {
      const q = getQuestionById(id);
      if (q) {
        found.push(q);
      } else {
        notFound.push(id);
      }
    }

    if (notFound.length > 0) {
      throw new Error(
        `[PromptEngine] Could not find questions for IDs: ${notFound.join(', ')}`
      );
    }

    return _buildPrompt(slideId, found);
  }

  /**
   * Get all questions belonging to a slide.
   *
   * @param {string} slideId
   * @returns {Question[]} Array of questions (empty if slide not found).
   */
  function getSlideQuestions(slideId) {
    const map = _getSlideMap();
    return map.get(slideId) || [];
  }

  /**
   * Get an ordered Map of all slides and their questions.
   *
   * @returns {Map<string, Question[]>}
   */
  function getAllSlides() {
    return _getSlideMap();
  }

  /**
   * Get the ordered array of slide IDs.
   *
   * @returns {string[]}
   */
  function getSlideOrder() {
    return [..._getSlideMap().keys()];
  }

  /**
   * Find a single question by its question_id.
   *
   * @param {string} questionId
   * @returns {Question | null}
   */
  function getQuestionById(questionId) {
    return _questions.find((q) => q.question_id === questionId) || null;
  }

  /* ------------------------------------------------------------------ */
  /*  Expose on window                                                    */
  /* ------------------------------------------------------------------ */

  window.PromptEngine = {
    init,
    generatePrompt,
    generateContinuePrompt,
    generateMissingPrompt,
    getSlideQuestions,
    getAllSlides,
    getSlideOrder,
    getQuestionById,
  };
})();

/**
 * @file validator.js
 * @description Validates parsed answer objects against the required schema,
 *   detects duplicates, generates validation metadata, and computes
 *   missing-question stats per slide. Exposes a global `Validator` object.
 */

(function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /*  Internal state                                                     */
  /* ------------------------------------------------------------------ */

  /** @type {Set<string>|null} */
  let _allQuestionIds = null;

  /* ------------------------------------------------------------------ */
  /*  Schema definition                                                  */
  /* ------------------------------------------------------------------ */

  /**
   * Map of field name → expected type.
   * Nested objects are described with their own sub-map.
   */
  const REQUIRED_STRING_FIELDS = [
    'question_id',
    'definition',
    'technical_explanation',
    'real_project_example',
    'best_practice',
    'interview_answer'
  ];

  const NESTED_OBJECT_FIELDS = {
    architecture_note: {
      required: ['description', 'mermaid_graph'],
      canBeEmpty: ['mermaid_graph']
    },
    troubleshooting: {
      required: ['description', 'table'],
      canBeEmpty: ['table']
    },
    differentiator: {
      required: ['description', 'comparison_table'],
      canBeEmpty: ['description', 'comparison_table']
    }
  };

  /* ------------------------------------------------------------------ */
  /*  Helpers                                                            */
  /* ------------------------------------------------------------------ */

  /**
   * Check whether a value is a non-empty string.
   *
   * @param {*} val
   * @returns {boolean}
   */
  function isNonEmptyString(val) {
    return typeof val === 'string' && val.trim().length > 0;
  }

  /**
   * Known Mermaid diagram type keywords.
   * @type {string[]}
   */
  const MERMAID_KEYWORDS = [
    'graph',
    'flowchart',
    'sequenceDiagram',
    'classDiagram',
    'stateDiagram',
    'erDiagram',
    'gantt',
    'pie',
    'journey',
    'gitGraph',
    'mindmap',
    'timeline',
    'quadrantChart',
    'sankey',
    'xychart',
    'block'
  ];

  /**
   * Basic check: does a mermaid_graph string start with a known keyword?
   *
   * @param {string} mermaidStr
   * @returns {boolean}
   */
  function isMermaidSyntaxValid(mermaidStr) {
    if (!mermaidStr || typeof mermaidStr !== 'string') return false;
    const trimmed = mermaidStr.trim();
    return MERMAID_KEYWORDS.some((kw) => trimmed.startsWith(kw));
  }

  /**
   * Check whether a markdown-ish table string contains pipe characters,
   * which is a minimal indicator of a valid markdown table.
   *
   * @param {string} tableStr
   * @returns {boolean}
   */
  function hasValidTable(tableStr) {
    return typeof tableStr === 'string' && tableStr.includes('|');
  }

  /**
   * Build `validation_metadata` for a single answer object.
   *
   * @param {Object} answer
   * @returns {Object}
   */
  function buildValidationMetadata(answer) {
    const mermaidGraph =
      answer.architecture_note && typeof answer.architecture_note === 'object'
        ? answer.architecture_note.mermaid_graph || ''
        : '';

    const table =
      answer.troubleshooting && typeof answer.troubleshooting === 'object'
        ? answer.troubleshooting.table || ''
        : '';

    const comparisonTable =
      answer.differentiator && typeof answer.differentiator === 'object'
        ? answer.differentiator.comparison_table || ''
        : '';

    const missingFields = [];

    // Check top-level string fields
    for (const field of REQUIRED_STRING_FIELDS) {
      if (!isNonEmptyString(answer[field])) {
        missingFields.push(field);
      }
    }

    // Check nested object fields
    for (const [objName, spec] of Object.entries(NESTED_OBJECT_FIELDS)) {
      if (!answer[objName] || typeof answer[objName] !== 'object') {
        missingFields.push(objName);
      } else {
        for (const subField of spec.required) {
          const val = answer[objName][subField];
          const allowEmpty = spec.canBeEmpty.includes(subField);
          if (typeof val !== 'string') {
            missingFields.push(`${objName}.${subField}`);
          } else if (!allowEmpty && val.trim().length === 0) {
            missingFields.push(`${objName}.${subField}`);
          }
        }
      }
    }

    // follow_up_questions
    if (!Array.isArray(answer.follow_up_questions)) {
      missingFields.push('follow_up_questions');
    }

    return {
      has_mermaid: mermaidGraph.trim().length > 0,
      mermaid_syntax_valid: isMermaidSyntaxValid(mermaidGraph),
      has_table: table.trim().length > 0 || comparisonTable.trim().length > 0,
      has_valid_table: hasValidTable(table) || hasValidTable(comparisonTable),
      is_complete: missingFields.length === 0,
      missing_fields: missingFields
    };
  }

  /* ------------------------------------------------------------------ */
  /*  Core validation (single answer)                                    */
  /* ------------------------------------------------------------------ */

  /**
   * @typedef {Object} SingleValidationResult
   * @property {boolean}  isValid
   * @property {string[]} errors
   * @property {string[]} warnings
   * @property {Object[]} validAnswers
   * @property {Object[]} invalidAnswers
   */

  /**
   * Validate a single answer object.
   *
   * @param {Object}      answer              – the answer to validate
   * @param {Set<string>} [existingQuestionIds] – IDs already in the master file
   * @returns {SingleValidationResult}
   */
  function validateSingle(answer, existingQuestionIds) {
    /** @type {string[]} */
    const errors = [];
    /** @type {string[]} */
    const warnings = [];
    let valid = true;

    const qid = answer.question_id;

    // --- question_id ---
    if (!isNonEmptyString(qid)) {
      errors.push('Missing or empty "question_id".');
      valid = false;
    } else {
      // Known question check
      if (_allQuestionIds && !_allQuestionIds.has(qid)) {
        warnings.push(`question_id "${qid}" is not in the known questions set.`);
      }

      // Duplicate check
      if (existingQuestionIds && existingQuestionIds.has(qid)) {
        warnings.push(`question_id "${qid}" already exists in master (duplicate).`);
        // Duplicates go to invalidAnswers
        const metadata = buildValidationMetadata(answer);
        answer.validation_metadata = metadata;
        return {
          isValid: false,
          errors,
          warnings,
          validAnswers: [],
          invalidAnswers: [answer]
        };
      }
    }

    // --- Top-level required string fields (skip question_id, already checked) ---
    for (const field of REQUIRED_STRING_FIELDS) {
      if (field === 'question_id') continue;
      if (!isNonEmptyString(answer[field])) {
        errors.push(`Missing or empty required field "${field}" in answer "${qid || '(unknown)'}".`);
        valid = false;
      }
    }

    // --- Nested object fields ---
    for (const [objName, spec] of Object.entries(NESTED_OBJECT_FIELDS)) {
      if (!answer[objName] || typeof answer[objName] !== 'object') {
        // Could be a flat string (common ChatGPT mistake)
        if (typeof answer[objName] === 'string') {
          errors.push(
            `"${objName}" in answer "${qid || '(unknown)'}" is a flat string but should be an object with keys: ${spec.required.join(', ')}.`
          );
        } else {
          errors.push(
            `Missing or invalid "${objName}" in answer "${qid || '(unknown)'}". Expected an object with keys: ${spec.required.join(', ')}.`
          );
        }
        valid = false;
      } else {
        for (const subField of spec.required) {
          const val = answer[objName][subField];
          const allowEmpty = spec.canBeEmpty.includes(subField);
          if (typeof val !== 'string') {
            errors.push(
              `"${objName}.${subField}" is missing or not a string in answer "${qid || '(unknown)'}".`
            );
            valid = false;
          } else if (!allowEmpty && val.trim().length === 0) {
            errors.push(
              `"${objName}.${subField}" is empty in answer "${qid || '(unknown)'}".`
            );
            valid = false;
          }
        }
      }
    }

    // --- follow_up_questions ---
    if (!Array.isArray(answer.follow_up_questions)) {
      errors.push(`"follow_up_questions" must be an array in answer "${qid || '(unknown)'}".`);
      valid = false;
    }

    // --- Build metadata ---
    const metadata = buildValidationMetadata(answer);
    answer.validation_metadata = metadata;

    return {
      isValid: valid,
      errors,
      warnings,
      validAnswers: valid ? [answer] : [],
      invalidAnswers: valid ? [] : [answer]
    };
  }

  /* ------------------------------------------------------------------ */
  /*  Core validation (batch)                                            */
  /* ------------------------------------------------------------------ */

  /**
   * @typedef {Object} BatchValidationResult
   * @property {boolean}  isValid
   * @property {string[]} errors
   * @property {string[]} warnings
   * @property {Object[]} validAnswers
   * @property {Object[]} invalidAnswers
   */

  /**
   * Validate an entire parsed `{ answers: [...] }` payload.
   *
   * @param {Object}      parsedData          – the object returned by ResponseParser.parse().data
   * @param {Set<string>} [existingQuestionIds] – IDs already present in the master file
   * @returns {BatchValidationResult}
   */
  function validate(parsedData, existingQuestionIds) {
    /** @type {string[]} */
    const errors = [];
    /** @type {string[]} */
    const warnings = [];
    /** @type {Object[]} */
    const validAnswers = [];
    /** @type {Object[]} */
    const invalidAnswers = [];

    if (!parsedData || !Array.isArray(parsedData.answers)) {
      errors.push('Parsed data must contain an "answers" array.');
      return { isValid: false, errors, warnings, validAnswers, invalidAnswers };
    }

    if (parsedData.answers.length === 0) {
      warnings.push('"answers" array is empty.');
    }

    for (const answer of parsedData.answers) {
      const res = validateSingle(answer, existingQuestionIds);
      errors.push(...res.errors);
      warnings.push(...res.warnings);
      validAnswers.push(...res.validAnswers);
      invalidAnswers.push(...res.invalidAnswers);
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings,
      validAnswers,
      invalidAnswers
    };
  }

  /* ------------------------------------------------------------------ */
  /*  Missing-question analysis                                          */
  /* ------------------------------------------------------------------ */

  /**
   * @typedef {Object} MissingQuestionsResult
   * @property {number} total      – total number of questions
   * @property {number} generated  – number answered
   * @property {number} missing    – number still unanswered
   * @property {Map<string, { expected: number, generated: number, missing: number, missingIds: string[] }>} perSlide
   */

  /**
   * Compare all questions against master answers and report coverage.
   *
   * @param {Object[]} allQuestions   – array of question objects, each with
   *                                    `question_id` and `slide_id` properties
   * @param {Object}   masterAnswers  – the master { answers: [...] } object
   * @returns {MissingQuestionsResult}
   */
  function getMissingQuestions(allQuestions, masterAnswers) {
    const answeredIds = new Set();
    if (masterAnswers && Array.isArray(masterAnswers.answers)) {
      for (const a of masterAnswers.answers) {
        if (a.question_id) answeredIds.add(a.question_id);
      }
    }

    /** @type {Map<string, { expected: number, generated: number, missing: number, missingIds: string[] }>} */
    const perSlide = new Map();

    let total = 0;
    let generated = 0;

    for (const q of allQuestions) {
      total++;
      const slideId = q.slide_id || 'unknown';
      if (!perSlide.has(slideId)) {
        perSlide.set(slideId, { expected: 0, generated: 0, missing: 0, missingIds: [] });
      }
      const slideStats = perSlide.get(slideId);
      slideStats.expected++;

      if (answeredIds.has(q.question_id)) {
        generated++;
        slideStats.generated++;
      } else {
        slideStats.missing++;
        slideStats.missingIds.push(q.question_id);
      }
    }

    return {
      total,
      generated,
      missing: total - generated,
      perSlide
    };
  }

  /* ------------------------------------------------------------------ */
  /*  Initialisation                                                     */
  /* ------------------------------------------------------------------ */

  /**
   * Initialise the validator with the full set of known question IDs.
   *
   * @param {Set<string>|string[]} allQuestionIds – all valid question_ids
   */
  function init(allQuestionIds) {
    if (allQuestionIds instanceof Set) {
      _allQuestionIds = allQuestionIds;
    } else if (Array.isArray(allQuestionIds)) {
      _allQuestionIds = new Set(allQuestionIds);
    } else {
      throw new Error('Validator.init() expects a Set or Array of question IDs.');
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Expose as global                                                   */
  /* ------------------------------------------------------------------ */

  window.Validator = Object.freeze({
    init,
    validate,
    validateSingle,
    getMissingQuestions
  });
})();

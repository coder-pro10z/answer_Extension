/**
 * @file responseParser.js
 * @description Extracts JSON from ChatGPT's response text. Handles markdown
 *   code fences, explanation prefixes, truncated JSON, trailing commas, and
 *   multiple JSON blocks. Exposes a global `ResponseParser` object.
 */

(function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /*  Helpers                                                            */
  /* ------------------------------------------------------------------ */

  /**
   * Strip markdown code fences from a string.
   * Handles ```json ... ```, ``` ... ```, and ~~~json ... ~~~.
   *
   * @param {string} text
   * @returns {string} The text with code fences removed.
   */
  function stripCodeFences(text) {
    // Match ```json\n...\n``` or ```\n...\n``` (and ~~~ variants)
    // Use a replacer that keeps only the inner content.
    return text.replace(/```(?:json)?\s*\n?([\s\S]*?)```/g, '$1')
               .replace(/~~~(?:json)?\s*\n?([\s\S]*?)~~~/g, '$1');
  }

  /**
   * Remove trailing commas before closing braces / brackets.
   * E.g.  [1, 2, 3,]  →  [1, 2, 3]
   *
   * @param {string} jsonStr
   * @returns {string}
   */
  function stripTrailingCommas(jsonStr) {
    return jsonStr.replace(/,\s*([\]}])/g, '$1');
  }

  /**
   * Find the outermost JSON object substring that contains an "answers" key
   * by walking the string and counting brace depth.
   *
   * @param {string} text  – the full (fence-stripped) response text
   * @returns {{ json: string, start: number, end: number } | null}
   */
  function findAnswersJsonBlock(text) {
    if (!text) return null;
    const norm = text.replace(/[“”]/g, '"');
    const candidates = [];
    let depth = 0;
    let blockStart = -1;
    let inString = false;
    let escapeNext = false;

    for (let i = 0; i < norm.length; i++) {
      const ch = norm[i];
      if (escapeNext) { escapeNext = false; continue; }
      if (ch === '\\' && inString) { escapeNext = true; continue; }
      if (ch === '"') { inString = !inString; continue; }
      if (inString) continue;

      if (ch === '{' || ch === '[') {
        if (depth === 0) blockStart = i;
        depth++;
      } else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0 && blockStart !== -1) {
          const cand = norm.substring(blockStart, i + 1);
          if (cand.includes('"question_id"') || /["']answers?["']/i.test(cand)) {
            candidates.push({
              json: cand,
              start: blockStart,
              end: i + 1
            });
          }
          blockStart = -1;
        }
        if (depth < 0) depth = 0;
      }
    }

    if (depth > 0 && blockStart !== -1) {
      const partial = norm.substring(blockStart);
      if (partial.includes('"question_id"') || /["']answers?["']/i.test(partial)) {
        return {
          json: partial,
          start: blockStart,
          end: norm.length,
          truncated: true
        };
      }
    }

    if (candidates.length > 0) {
      return candidates[candidates.length - 1];
    }

    return null;
  }

  /* ------------------------------------------------------------------ */
  /*  Public API                                                         */
  /* ------------------------------------------------------------------ */

  /**
   * @typedef {Object} ParseResult
   * @property {boolean}      success  – whether parsing succeeded
   * @property {Object|null}  data     – the parsed { answers: [...] } object
   * @property {string|null}  error    – human-readable error (null on success)
   * @property {string}       rawText  – the original text that was fed in
   */

  /**
   * Parse ChatGPT's raw response text and extract the JSON answers payload.
   *
   * @param {string} rawText – the raw response text from ChatGPT
   * @returns {ParseResult}
   */
  function parse(rawText) {
    /** @type {ParseResult} */
    const result = { success: false, data: null, error: null, rawText };

    if (!rawText || typeof rawText !== 'string') {
      result.error = 'Input is empty or not a string.';
      return result;
    }

    try {
      // 1. Strip markdown code fences
      const stripped = stripCodeFences(rawText);

      // 2. Locate the JSON block containing "answers"
      const block = findAnswersJsonBlock(stripped);

      if (!block) {
        result.error = 'No JSON object containing an "answers" key was found in the response.';
        return result;
      }

      if (block.truncated) {
        result.error =
          'JSON appears truncated (unbalanced braces). Partial content found but cannot be parsed.';
        return result;
      }

      // 3. Clean trailing commas and attempt to parse
      let cleaned = stripTrailingCommas(block.json);
      cleaned = cleaned.replace(/\u00A0/g, ' ').replace(/[\u200B-\u200D\uFEFF]/g, '');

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

      /** @type {Object} */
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
        result.error = `JSON.parse failed: ${parseErr.message}${snippet}`;
        return result;
      }

      // 4. Validate and normalize answers array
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
        result.error = 'Parsed JSON does not contain a valid array of answers (with question_id).';
        return result;
      }

      result.success = true;
      result.data = { answers: answersArray };
    } catch (err) {
      result.error = `Unexpected error during parsing: ${err.message}`;
    }

    return result;
  }

  /**
   * Extract text from a DOM element (the assistant's message container),
   * then parse it for JSON answers.
   *
   * @param {HTMLElement} element – the DOM node whose textContent to parse
   * @returns {ParseResult}
   */
  function extractFromDOM(element) {
    if (!element || typeof element.textContent !== 'string') {
      return {
        success: false,
        data: null,
        error: 'Invalid DOM element supplied.',
        rawText: ''
      };
    }

    return parse(element.textContent);
  }

  /* ------------------------------------------------------------------ */
  /*  Expose as global                                                   */
  /* ------------------------------------------------------------------ */

  window.ResponseParser = Object.freeze({
    parse,
    extractFromDOM
  });
})();

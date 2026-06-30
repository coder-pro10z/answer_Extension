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
    const candidates = [];
    let depth = 0;
    let blockStart = -1;
    let inString = false;
    let escapeNext = false;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];

      if (escapeNext) {
        escapeNext = false;
        continue;
      }

      if (ch === '\\' && inString) {
        escapeNext = true;
        continue;
      }

      if (ch === '"') {
        inString = !inString;
        continue;
      }

      if (inString) continue;

      if (ch === '{') {
        if (depth === 0) {
          blockStart = i;
        }
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0 && blockStart !== -1) {
          candidates.push({
            json: text.substring(blockStart, i + 1),
            start: blockStart,
            end: i + 1
          });
          blockStart = -1;
        }
        // Guard against going negative (malformed input)
        if (depth < 0) depth = 0;
      }
    }

    // If braces are still open we have truncated JSON
    if (depth > 0 && blockStart !== -1) {
      const partial = text.substring(blockStart);
      // Only treat as candidate if it mentions "answers"
      if (partial.includes('"answers"')) {
        return {
          json: partial,
          start: blockStart,
          end: text.length,
          truncated: true
        };
      }
    }

    // Pick the candidate that contains an "answers" key
    for (const candidate of candidates) {
      if (candidate.json.includes('"answers"')) {
        return candidate;
      }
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
      const cleaned = stripTrailingCommas(block.json);

      /** @type {Object} */
      let parsed;
      try {
        parsed = JSON.parse(cleaned);
      } catch (parseErr) {
        result.error = `JSON.parse failed: ${parseErr.message}`;
        return result;
      }

      // 4. Validate that `answers` is an array
      if (!parsed || !Array.isArray(parsed.answers)) {
        result.error =
          'Parsed JSON does not contain a valid "answers" array.';
        return result;
      }

      result.success = true;
      result.data = parsed;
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

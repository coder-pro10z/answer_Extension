/**
 * Interview Generator - Content Script
 * 
 * Injected into ChatGPT pages. Handles:
 * - Prompt injection into ChatGPT's input
 * - Response completion detection via MutationObserver
 * - Response text extraction from the DOM
 * - AutoPilot DOM interactions
 */

(function () {
  'use strict';

  // ============================================================================
  // SELECTORS (configurable for resilience against ChatGPT UI changes)
  // ============================================================================

  const SELECTORS = {
    // Modern contenteditable input (current ChatGPT UI)
    // Use the most specific selector possible to avoid hitting Canvas / side panels
    richTextInput: '#prompt-textarea[contenteditable="true"], div[contenteditable="true"][data-lexical-editor="true"], div[contenteditable="true"][aria-multiline="true"]',
    // ChatGPT textarea (fallback for older UI)
    textArea: '#prompt-textarea',
    textAreaFallback: 'textarea[data-id="root"]',
    proseMirror: '.ProseMirror',

    // Send button
    sendButton: '[data-testid="send-button"]',
    sendButtonFallback: 'button[aria-label="Send prompt"]',
    sendButtonFallback2: 'form button:last-of-type',

    // Stop generating button
    stopButton: '[data-testid="stop-button"]',
    stopButtonFallback: 'button[aria-label="Stop generating"]',

    // Response containers
    assistantMessage: '[data-message-author-role="assistant"]',
    assistantMessageFallback: '.agent-turn',
    messageContent: '.markdown',

    // Conversation container (for MutationObserver)
    conversationContainer: '[role="presentation"]',
    conversationFallback: 'main',

    // Send button ready state
    sendButtonDisabled: 'button[disabled][data-testid="send-button"]'
  };


  // ============================================================================
  // DOM HELPERS
  // ============================================================================

  /**
   * Find an element using primary and fallback selectors
   */
  function findElement(...selectors) {
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (el) return el;
    }
    return null;
  }

  /**
   * Find all elements matching selectors
   */
  function findAllElements(...selectors) {
    for (const selector of selectors) {
      const els = document.querySelectorAll(selector);
      if (els.length > 0) return Array.from(els);
    }
    return [];
  }

  /**
   * Wait for an element to appear in the DOM
   */
  function waitForElement(selectors, timeout = 10000) {
    return new Promise((resolve, reject) => {
      const selectorList = Array.isArray(selectors) ? selectors : [selectors];

      // Check if element already exists
      const existing = findElement(...selectorList);
      if (existing) {
        resolve(existing);
        return;
      }

      const observer = new MutationObserver(() => {
        const el = findElement(...selectorList);
        if (el) {
          observer.disconnect();
          clearTimeout(timer);
          resolve(el);
        }
      });

      observer.observe(document.body, { childList: true, subtree: true });

      const timer = setTimeout(() => {
        observer.disconnect();
        reject(new Error(`Element not found: ${selectorList.join(', ')}`));
      }, timeout);
    });
  }

  // ============================================================================
  // PROMPT INJECTION
  // ============================================================================

  /**
   * Inject prompt text into ChatGPT's input field
   */
  async function injectPrompt(promptText) {
    try {
      // Try Modern contenteditable editor first (newest ChatGPT UI)
      let editor = findElement(SELECTORS.richTextInput);
      if (editor) {
        return await injectIntoContentEditable(editor, promptText);
      }
      // Try ProseMirror editor next
      editor = findElement(SELECTORS.proseMirror);
      if (editor) {
        return await injectIntoProseMirror(editor, promptText);
      }
      // Fallback to textarea (older UI)
      let textarea = findElement(SELECTORS.textArea, SELECTORS.textAreaFallback);
      if (textarea) {
        return await injectIntoTextarea(textarea, promptText);
      }
      // Wait a bit and retry
      await sleep(1000);
      editor = findElement(SELECTORS.richTextInput);
      if (editor) {
        return await injectIntoContentEditable(editor, promptText);
      }
      editor = findElement(SELECTORS.proseMirror);
      if (editor) {
        return await injectIntoProseMirror(editor, promptText);
      }
      textarea = findElement(SELECTORS.textArea, SELECTORS.textAreaFallback);
      if (textarea) {
        return await injectIntoTextarea(textarea, promptText);
      }
      return { success: false, error: 'Could not find ChatGPT input field' };

    } catch (error) {
      return { success: false, error: `Injection error: ${error.message}` };
    }
  }

  /**
   * Reliably clear and fill a contenteditable div (ChatGPT prompt box)
   */
  async function clearAndFill(el, text) {
    el.focus();
    await sleep(150);

    // Step 1: Select all content via Range API
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    await sleep(80);

    // Step 2: Replace via execCommand (works with Lexical/ProseMirror React editors)
    document.execCommand('insertText', false, text);
    await sleep(150);

    // Step 3: Verify the text landed correctly
    const currentText = el.textContent || el.innerText || '';
    if (!currentText.includes(text.substring(0, 50))) {
      // Text didn't land — try the nuclear option: delete all then type
      el.focus();
      await sleep(100);
      // Dispatch Ctrl+A keyboard event to trigger editor's own selectAll
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true }));
      await sleep(80);
      document.execCommand('insertText', false, text);
      await sleep(150);
    }

    // Step 4: Fire input events so React/Lexical knows the value changed
    el.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: text, bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(200);
  }

  /**
   * Inject into a modern contenteditable div (ChatGPT's current UI)
   */
  async function injectIntoContentEditable(div, text) {
    await clearAndFill(div, text);
    return await clickSendButton();
  }

  /**
   * Inject into ProseMirror editor (ChatGPT's contenteditable editor)
   */
  async function injectIntoProseMirror(editor, text) {
    await clearAndFill(editor, text);
    return await clickSendButton();
  }

  /**
   * Inject into textarea
   */
  async function injectIntoTextarea(textarea, text) {
    // Focus
    textarea.focus();
    await sleep(100);

    // Set value using native input value setter (bypasses React's synthetic event system)
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype, 'value'
    ).set;
    nativeInputValueSetter.call(textarea, text);

    // Dispatch events
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.dispatchEvent(new Event('change', { bubbles: true }));

    await sleep(200);

    // Click send button
    return await clickSendButton();
  }

  /**
   * Find and click the send button
   */
  async function clickSendButton() {
    await sleep(300);

    const sendBtn = findElement(
      SELECTORS.sendButton,
      SELECTORS.sendButtonFallback,
      SELECTORS.sendButtonFallback2
    );

    if (!sendBtn) {
      return { success: false, error: 'Send button not found' };
    }

    if (sendBtn.disabled) {
      // Wait for button to become enabled
      await sleep(500);
      if (sendBtn.disabled) {
        return { success: false, error: 'Send button is disabled' };
      }
    }

    sendBtn.click();
    await sleep(200);

    return { success: true };
  }

  // ============================================================================
  // COMPLETION DETECTION
  // ============================================================================

  /**
   * Wait for ChatGPT to finish generating a response
   */
  function waitForCompletion(timeout = 120000) {
    return new Promise((resolve) => {
      let resolved = false;
      let stabilityTimer = null;
      let lastMutationTime = Date.now();
      const STABILITY_THRESHOLD = 3000; // ms with no mutations = done

      // Keep background Service Worker alive during long generation
      const keepAlive = setInterval(() => {
        if (!resolved) {
          chrome.runtime.sendMessage({ type: 'PING' }).catch(() => {});
        }
      }, 10000);

      // Method 1: Watch for stop button to disappear
      const checkStopButton = setInterval(() => {
        if (resolved) return;

        const stopBtn = findElement(SELECTORS.stopButton, SELECTORS.stopButtonFallback);
        if (!stopBtn) {
          // Stop button gone — might be done, but wait for stability
          const timeSinceLastMutation = Date.now() - lastMutationTime;
          if (timeSinceLastMutation > STABILITY_THRESHOLD) {
            finish(true);
          }
        }
      }, 500);

      // Method 2: MutationObserver for DOM stability
      const container = findElement(
        SELECTORS.conversationContainer,
        SELECTORS.conversationFallback
      ) || document.body;

      const observer = new MutationObserver(() => {
        lastMutationTime = Date.now();

        // Reset stability timer
        if (stabilityTimer) clearTimeout(stabilityTimer);
        stabilityTimer = setTimeout(() => {
          // No mutations for STABILITY_THRESHOLD ms
          const stopBtn = findElement(SELECTORS.stopButton, SELECTORS.stopButtonFallback);
          if (!stopBtn) {
            finish(true);
          }
        }, STABILITY_THRESHOLD);
      });

      observer.observe(container, {
        childList: true,
        subtree: true,
        characterData: true
      });

      // Timeout
      const timeoutTimer = setTimeout(() => {
        finish(false, 'Response timeout');
      }, timeout);

      function finish(success, error = null) {
        if (resolved) return;
        resolved = true;

        clearInterval(keepAlive);
        clearInterval(checkStopButton);
        if (stabilityTimer) clearTimeout(stabilityTimer);
        clearTimeout(timeoutTimer);
        observer.disconnect();

        resolve({ success, error });
      }
    });
  }

  // ============================================================================
  // RESPONSE EXTRACTION
  // ============================================================================

  /**
   * Extract the last assistant message text from the DOM
   */
  function extractResponse() {
    try {
      // Get all assistant messages
      const messages = findAllElements(
        SELECTORS.assistantMessage,
        SELECTORS.assistantMessageFallback
      );

      if (messages.length === 0) {
        return { success: false, error: 'No assistant messages found', text: '' };
      }

      // Get the last message
      const lastMessage = messages[messages.length - 1];

      // Try to get the markdown content within it
      const markdownEl = lastMessage.querySelector(SELECTORS.messageContent);
      const contentEl = markdownEl || lastMessage;

      // Get text content
      const text = contentEl.textContent || contentEl.innerText || '';

      if (!text.trim()) {
        return { success: false, error: 'Assistant message is empty', text: '' };
      }

      // Also try to get innerHTML for better JSON extraction (preserves structure)
      const html = contentEl.innerHTML || '';

      // Try to find code blocks which often contain the JSON
      const codeBlocks = contentEl.querySelectorAll('pre code');
      let jsonText = text;

      if (codeBlocks.length > 0) {
        // Prefer the last code block (likely the JSON)
        const lastCodeBlock = codeBlocks[codeBlocks.length - 1];
        const codeText = lastCodeBlock.textContent || '';

        // Check if this code block contains our answers JSON
        if (codeText.includes('"question_id"') || /["']answers?["']/i.test(codeText)) {
          jsonText = codeText;
        }
      }

      return {
        success: true,
        text: jsonText,
        fullText: text,
        error: null
      };

    } catch (error) {
      return { success: false, error: `Extraction error: ${error.message}`, text: '' };
    }
  }

  // ============================================================================
  // CLIPBOARD COPY (for manual mode)
  // ============================================================================

  /**
   * Copy text to clipboard
   */
  async function copyToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return { success: true };
    } catch (error) {
      // Fallback for clipboard API failure
      try {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
        return { success: true };
      } catch (fallbackError) {
        return { success: false, error: `Clipboard error: ${fallbackError.message}` };
      }
    }
  }

  // ============================================================================
  // VISUAL FEEDBACK
  // ============================================================================

  /**
   * Show a toast notification on the ChatGPT page
   */
  function showToast(message, type = 'info', duration = 3000) {
    // Remove existing toast
    const existing = document.getElementById('ig-toast');
    if (existing) existing.remove();

    const toast = document.createElement('div');
    toast.id = 'ig-toast';

    const colors = {
      info: '#3b82f6',
      success: '#10b981',
      error: '#ef4444',
      warning: '#f59e0b'
    };

    toast.style.cssText = `
      position: fixed;
      bottom: 80px;
      right: 20px;
      padding: 12px 20px;
      background: ${colors[type] || colors.info};
      color: white;
      border-radius: 8px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: 14px;
      font-weight: 500;
      z-index: 99999;
      box-shadow: 0 4px 12px rgba(0,0,0,0.3);
      opacity: 0;
      transform: translateY(10px);
      transition: all 0.3s ease;
      max-width: 400px;
    `;

    toast.textContent = `🤖 ${message}`;
    document.body.appendChild(toast);

    // Animate in
    requestAnimationFrame(() => {
      toast.style.opacity = '1';
      toast.style.transform = 'translateY(0)';
    });

    // Remove after duration
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(10px)';
      setTimeout(() => toast.remove(), 300);
    }, duration);
  }

  // ============================================================================
  // STATUS INDICATOR
  // ============================================================================

  let statusIndicator = null;

  /**
   * Show/update a persistent status indicator
   */
  function showStatus(message, isActive = true) {
    if (!statusIndicator) {
      statusIndicator = document.createElement('div');
      statusIndicator.id = 'ig-status';
      statusIndicator.style.cssText = `
        position: fixed;
        top: 10px;
        right: 10px;
        padding: 8px 16px;
        background: rgba(15, 23, 42, 0.9);
        backdrop-filter: blur(10px);
        color: #e2e8f0;
        border-radius: 8px;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
        font-size: 13px;
        z-index: 99999;
        border: 1px solid rgba(59, 130, 246, 0.3);
        display: flex;
        align-items: center;
        gap: 8px;
        box-shadow: 0 4px 12px rgba(0,0,0,0.2);
      `;
      document.body.appendChild(statusIndicator);
    }

    const pulse = isActive
      ? '<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#10b981;animation:ig-pulse 1.5s infinite;"></span>'
      : '<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#6b7280;"></span>';

    statusIndicator.innerHTML = `${pulse} ${message}`;

    // Add pulse animation if not already present
    if (!document.getElementById('ig-styles')) {
      const style = document.createElement('style');
      style.id = 'ig-styles';
      style.textContent = `
        @keyframes ig-pulse {
          0%, 100% { opacity: 1; }
          50% { opacity: 0.4; }
        }
      `;
      document.head.appendChild(style);
    }
  }

  /**
   * Hide the status indicator
   */
  function hideStatus() {
    if (statusIndicator) {
      statusIndicator.remove();
      statusIndicator = null;
    }
  }

  // ============================================================================
  // MESSAGE HANDLING
  // ============================================================================

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    handleContentMessage(message).then(sendResponse);
    return true; // Async response
  });

  async function handleContentMessage(message) {
    switch (message.type) {

      case 'INJECT_PROMPT':
        showStatus('Injecting prompt...');
        const injectResult = await injectPrompt(message.prompt);
        if (injectResult.success) {
          showToast('Prompt sent!', 'success');
          showStatus('Waiting for response...', true);
        } else {
          showToast(`Injection failed: ${injectResult.error}`, 'error');
          hideStatus();
        }
        return injectResult;

      case 'WAIT_FOR_COMPLETION':
        showStatus('Waiting for ChatGPT response...', true);
        const waitResult = await waitForCompletion(message.timeout || 120000);
        if (waitResult.success) {
          showStatus('Response received!', false);
          showToast('Response complete!', 'success');
        } else {
          showToast(`Wait failed: ${waitResult.error}`, 'error');
          hideStatus();
        }
        return waitResult;

      case 'EXTRACT_RESPONSE':
        showStatus('Extracting response...');
        const extractResult = extractResponse();
        if (extractResult.success) {
          showToast('Response extracted', 'success');
        } else {
          showToast(`Extraction failed: ${extractResult.error}`, 'error');
        }
        hideStatus();
        return extractResult;

      case 'COPY_TO_CLIPBOARD':
        const copyResult = await copyToClipboard(message.text);
        if (copyResult.success) {
          showToast('Copied to clipboard!', 'success');
        } else {
          showToast('Failed to copy', 'error');
        }
        return copyResult;

      case 'SHOW_TOAST':
        showToast(message.message, message.toastType || 'info', message.duration || 3000);
        return { success: true };

      case 'SHOW_STATUS':
        showStatus(message.message, message.isActive);
        return { success: true };

      case 'HIDE_STATUS':
        hideStatus();
        return { success: true };

      case 'PING':
        return { success: true, page: 'chatgpt', url: window.location.href };

      default:
        return { error: `Unknown content message type: ${message.type}` };
    }
  }

  // ============================================================================
  // UTILITIES
  // ============================================================================

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // ============================================================================
  // INIT
  // ============================================================================

  console.log('[InterviewGenerator] Content script loaded on', window.location.href);

})();

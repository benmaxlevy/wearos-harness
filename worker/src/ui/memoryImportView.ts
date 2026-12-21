import {
  estimateCoreTokens,
  MAX_IMPORT_CANDIDATE_LENGTH,
  MAX_IMPORT_TEXT_LENGTH,
  normalizeMemoryText,
  tokenizeMemoryText,
} from '../assistant-memory/importRules';
import { CORE_PROFILE_TOKEN_LIMIT } from '../assistant-memory/repository';
import type { AssistantMemory } from '../types/assistant-memory';
import type { ImportRow } from '../types/assistant-memory-import';
import { escapeHtml as e, renderPageShell, type PageNavContext } from './layout';

type Nav = Extract<PageNavContext, { signedIn: true }>;

const BASE_PATH = '/setup/memory';

export const IMPORT_PROMPT =
  'List the durable information you remember about me from saved memories and prior conversations. Include personal details, preferences, recurring goals, relationships, work and tools, and instructions about how I like you to respond. Give one fact per line, with a date if known, in one plain-text code block. Preserve specifics, distinguish uncertain information, and omit passwords, secrets and irrelevant chat history. Tell me if your list is incomplete.';

const HEADER_HTML =
  '<h1>Import memories</h1><p class="subtitle">Bring personal facts from ChatGPT, Claude, Gemini, or another assistant.</p>';

export const COPY_SCRIPT = `(() => {
  const button = document.getElementById('copy-import-prompt');
  const field = document.getElementById('import-prompt');
  const feedback = document.getElementById('copy-import-feedback');
  if (!button || !field || !feedback) return;
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(field.value);
      feedback.textContent = 'Prompt copied.';
    } catch {
      field.focus();
      field.select();
      feedback.textContent = 'Select and copy the prompt above.';
    }
  });
})();`;

export const CAPACITY_SCRIPT = `(() => {
  const form = document.getElementById('import-review');
  const saveButton = document.getElementById('import-save');
  const status = document.getElementById('import-capacity');
  if (!form || !status) return;
  const limit = Number(form.dataset.limit || '500');
  const encoder = new TextEncoder();
  function update() {
    let total = Number(form.dataset.usage || '0');
    const removed = new Set();
    form.querySelectorAll('.import-row').forEach((row) => {
      const discard = row.querySelector('[name^="discard_"]');
      if (discard && discard.checked) return;
      const select = row.querySelector('select');
      const option = select && select.selectedOptions ? select.selectedOptions[0] : null;
      if (select && select.value && !removed.has(select.value)) {
        total -= Number((option && option.dataset.core) || '0');
        removed.add(select.value);
      }
      const core = row.querySelector('[name^="core_"]');
      const textarea = row.querySelector('textarea');
      if (core && core.checked && textarea) {
        total += Math.ceil(encoder.encode(textarea.value.trim()).length / 3) + 4;
      }
    });
    if (saveButton) saveButton.disabled = total > limit;
    status.textContent = total > limit
      ? 'Core capacity exceeded. Unpin a fact or save it outside core.'
      : 'Projected core profile: ~' + total + ' of ~' + limit + ' tokens.';
  }
  form.addEventListener('input', update);
  form.addEventListener('change', update);
  update();
})();`;

/** Content-Security-Policy hash of `COPY_SCRIPT`. */
export const IMPORT_COPY_SCRIPT_CSP_HASH = "'sha256-ge6GyZJN8d65P68eHS6aT8wLLOPbn/7tdAOCXAbJLF8='";

/** Content-Security-Policy hash of `CAPACITY_SCRIPT`. */
export const IMPORT_CAPACITY_SCRIPT_CSP_HASH = "'sha256-jGBeu0mNfC/qU/YzITZRSFHxlJTKZF4GpKkH0bmXgIc='";

function renderShell(nav: Nav, body: string): string {
  return renderPageShell({
    title: 'Import memories · Wear OS Capture',
    nav,
    body: `<div class="assistant-memory-page">${HEADER_HTML}${body}</div>`,
  });
}

export function importPaste(nav: Nav, text = '', error?: string): string {
  const errorHtml = error
    ? `<p role="alert" class="notice notice-error">${e(error)}</p>`
    : '';
  return renderShell(
    nav,
    `${errorHtml}
    <section class="card card-stack">
      <h2>1 &nbsp;Copy this prompt into your current assistant</h2>
      <label class="field">
        <textarea id="import-prompt" rows="7" readonly aria-label="Prompt to copy">${e(IMPORT_PROMPT)}</textarea>
      </label>
      <button type="button" class="btn btn-secondary" id="copy-import-prompt">Copy prompt</button>
      <span id="copy-import-feedback" role="status"></span>
    </section>
    <form action="${BASE_PATH}/import" method="post" class="assistant-memory-form">
      <input type="hidden" name="csrf_token" value="${e(nav.csrfToken)}">
      <div class="card card-stack">
        <label class="field">2 &nbsp;Paste the response
          <textarea name="text" rows="8" required maxlength="${MAX_IMPORT_TEXT_LENGTH}" placeholder="Paste plain text here…">${e(text)}</textarea>
          <span class="field-hint">Up to ${MAX_IMPORT_TEXT_LENGTH.toLocaleString('en-US')} characters.</span>
        </label>
      </div>
      <div class="assistant-memory-actions">
        <button class="btn btn-primary">Extract facts</button>
        <a href="${BASE_PATH}">Cancel</a>
      </div>
    </form>
    <script>${COPY_SCRIPT}</script>`,
  );
}

function renderRowWarnings(
  row: ImportRow,
  rowIndex: number,
  allRows: ImportRow[],
  existing: AssistantMemory[],
): string {
  if (row.discard) {
    return '';
  }

  const normalizedContent = normalizeMemoryText(row.content);
  if (!normalizedContent) {
    return '';
  }

  const hasDuplicateCandidate = allRows.some(
    (other, otherIndex) =>
      otherIndex !== rowIndex &&
      !other.discard &&
      normalizeMemoryText(other.content) === normalizedContent,
  );
  const hasDuplicateExisting = existing.some(
    (memory) =>
      memory.memoryId !== row.replace?.memoryId &&
      normalizeMemoryText(memory.content) === normalizedContent,
  );

  const duplicateHtml =
    hasDuplicateCandidate || hasDuplicateExisting
      ? '<p class="notice notice-warn">Possible duplicate: review this fact before saving.</p>'
      : '';

  const rowTokens = new Set(tokenizeMemoryText(row.content).filter((word) => word.length > 4));
  const conflictHtml =
    rowTokens.size === 0
      ? ''
      : existing
          .filter((memory) => {
            if (memory.memoryId === row.replace?.memoryId) {
              return false;
            }
            if (normalizeMemoryText(memory.content) === normalizedContent) {
              return false;
            }
            return tokenizeMemoryText(memory.content).some(
              (word) => word.length > 4 && rowTokens.has(word),
            );
          })
          .map(
            (memory) =>
              `<p class="muted">Possible conflict with existing: ${e(memory.content)}</p>`,
          )
          .join('');

  return `${duplicateHtml}${conflictHtml}`;
}

export function importReview(
  nav: Nav,
  reviewId: string,
  rows: ImportRow[],
  existing: AssistantMemory[],
  usage: number,
  error?: string,
): string {
  const errorHtml = error
    ? `<p class="notice notice-error" role="alert">${e(error)}</p>`
    : '';

  const cardsHtml = rows
    .map((row, index) => {
      const warningsHtml = renderRowWarnings(row, index, rows, existing);
      const optionsHtml = existing
        .map((memory) => {
          const coreTokens = memory.core ? estimateCoreTokens(memory.content) : 0;
          const selected = row.replace?.memoryId === memory.memoryId ? ' selected' : '';
          return `<option data-core="${coreTokens}" value="${e(memory.memoryId)}"${selected}>Replace: ${e(memory.content)}</option>`;
        })
        .join('');

      return `<section class="card card-stack import-row">
        ${warningsHtml}
        <label class="field">Fact ${index + 1}
          <textarea name="content_${index}" rows="3" maxlength="${MAX_IMPORT_CANDIDATE_LENGTH}">${e(row.content)}</textarea>
          <span class="field-hint">Up to ${MAX_IMPORT_CANDIDATE_LENGTH.toLocaleString('en-US')} characters per fact.</span>
        </label>
        <label><input type="checkbox" name="core_${index}" value="1"${row.core ? ' checked' : ''}> Pin to core</label>
        <label><input type="checkbox" name="discard_${index}" value="1"${row.discard ? ' checked' : ''}> Discard this suggestion</label>
        <label class="field">Existing memory review
          <select name="replace_${index}">
            <option value="">Keep existing memories and save as a new fact</option>
            ${optionsHtml}
          </select>
        </label>
      </section>`;
    })
    .join('');

  const saveButtonHtml =
    rows.length > 0
      ? '<button id="import-save" class="btn btn-primary">Save selected</button>'
      : '';
  const scriptHtml = rows.length > 0 ? `<script>${CAPACITY_SCRIPT}</script>` : '';

  return renderShell(
    nav,
    `<h2>Review extracted facts</h2>
    <p class="subtitle">Choose what to save. No existing memory is changed without your approval. Discard duplicates or choose a replacement where needed.</p>
    ${errorHtml}
    <form id="import-review" data-usage="${usage}" data-limit="${CORE_PROFILE_TOKEN_LIMIT}" method="post" action="${BASE_PATH}/import/${encodeURIComponent(reviewId)}" class="assistant-memory-form">
      <input type="hidden" name="csrf_token" value="${e(nav.csrfToken)}">
      ${cardsHtml || '<p>No facts were extracted.</p>'}
      <p class="muted">Core profile: ~${usage} of ~${CORE_PROFILE_TOKEN_LIMIT} tokens used before this import. Capacity is checked when saving.</p>
      <p id="import-capacity" role="status"></p>
      <div class="assistant-memory-actions">
        ${saveButtonHtml}
        <a href="${BASE_PATH}/import">Back to pasted text</a>
        <a href="${BASE_PATH}">Cancel</a>
      </div>
    </form>
    ${scriptHtml}`,
  );
}

export function importComplete(nav: Nav, summary: string): string {
  return renderShell(
    nav,
    `<section class="card card-stack"><h2>Import complete</h2><p>${e(summary)}</p><a href="${BASE_PATH}">View Memory</a></section>`,
  );
}

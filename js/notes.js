import { DB } from './db.js';
import { escapeHtml, renderTextWithHashtags, showToast, confirmModal, guardUnsavedChanges } from './utils.js';
import { ICON_NOTEBOOK, ICON_LIGHTBULB, ICON_EDIT, ICON_DELETE } from './icons.js';
import { attachSelectionToolbar } from './services/selectionToolbarService.js';
import { getOutputsByKind, renderLegacyReflectionItem, renderLegacyMotivationItem } from './outputs.js';

// 「功能簡化」精簡：原本分開的「閱讀動機」「閱讀後輸出」（outputs.js 的
// 兩個表單）跟「快速筆記」（這個檔案）三個各自獨立的分頁，合併成單一個
// 「閱讀心得」區塊，介面上只留一個乾淨的純文字輸入框——不再有三組
// 各自獨立的表單、標題、動機／心得標籤、格式化工具列。既有的三種資料
// 完全不遷移、不刪除：notes 表跟 outputs 表（kind='reflection'／
// kind='motivation'）都繼續留著原本的欄位與內容，這裡只是把「讀取」跟
// 「新增」的入口收斂成一個——新增一律寫進 notes 表（本來就是比較單純的
// 那張表，之後也只有一種資料格式要維護），既有的 outputs 資料則繼續用
// outputs.js 匯出的 renderLegacyReflectionItem()／renderLegacyMotivationItem()
// 顯示（標籤 chip／HTML或 Markdown 相容內文／可調整日期都保留），三種來源
// 合併成同一份時間排序清單。
async function getNotesForBook(bookId) {
  const notes = await DB.getByIndex('notes', 'bookId', bookId);
  return notes.map((n) => ({ ...n, _source: 'notes' }));
}

async function getLegacyReflectionsForBook(bookId) {
  const reflections = await getOutputsByKind(bookId, 'reflection');
  return reflections.map((r) => ({ ...r, _source: 'outputs', _kind: 'reflection' }));
}

async function getLegacyMotivationsForBook(bookId) {
  const motivations = await getOutputsByKind(bookId, 'motivation');
  return motivations.map((m) => ({ ...m, _source: 'outputs', _kind: 'motivation' }));
}

// isEditing：這張卡片是不是正在被編輯——是的話整個 <p> 內文換成一個帶原始
// 內容的 <textarea>，右上角的「編輯／刪除」也換成「儲存／取消」，跟原本
// 唯讀狀態共用同一個 .output-item 外殼／同一組按鈕定位規則，只是內容跟按鈕
// 文字不同，不需要另外寫一套完全獨立的卡片樣板。舊 outputs 資料沒有這個
// 行內編輯功能（沿用合併前就有的限制，見 outputs.js 的 renderLegacyReflectionItem），
// 只有 notes 來源的項目會走這裡。data-source="notes"：跟舊 outputs 項目共用
// 同一批 .output-delete class，靠這個屬性分流刪除時該動哪張表。
// batchActive：批量選取模式有沒有開啟（見下面 renderPersonalNotes 的
// batchState）。正在編輯中的卡片不顯示勾選框——編輯跟合併是互斥的兩種
// 「對這則筆記做什麼」的意圖，同時出現容易誤觸。
function noteItem(note, isEditing, batchActive, isChecked) {
  const checkboxHtml = batchActive && !isEditing
    ? `<label class="note-select-checkbox"><input type="checkbox" class="note-batch-checkbox" data-id="${note.id}" ${isChecked ? 'checked' : ''}></label>`
    : '';
  if (isEditing) {
    return `
      <div class="output-item" data-id="${note.id}" data-source="notes">
        <div class="output-item-actions">
          <button type="button" class="btn btn-primary output-save-edit" data-id="${note.id}">儲存</button>
          <button type="button" class="btn output-cancel-edit" data-id="${note.id}">取消</button>
        </div>
        <textarea class="output-edit-textarea" rows="8">${escapeHtml(note.text)}</textarea>
        <div class="output-date">${escapeHtml((note.createdAt || '').slice(0, 10))}</div>
      </div>
    `;
  }
  return `
    <div class="output-item${batchActive ? ' is-batch-selectable' : ''}" data-id="${note.id}" data-source="notes">
      ${checkboxHtml}
      <div class="output-item-actions">
        <button type="button" class="btn output-edit" data-id="${note.id}" data-tooltip="編輯" aria-label="編輯">${ICON_EDIT}</button>
        <button type="button" class="btn btn-danger output-delete" data-id="${note.id}" data-source="notes" data-tooltip="刪除" aria-label="刪除">${ICON_DELETE}</button>
      </div>
      <p>${renderTextWithHashtags(note.text)}</p>
      <div class="output-date">${escapeHtml((note.createdAt || '').slice(0, 10))}</div>
    </div>
  `;
}

// editingId：目前正在編輯中的那一條筆記 id（同一時間只開放編輯一條，符合
// 一般「行內編輯」的直覺——同時開兩條編輯欄容易搞不清楚哪個「儲存」對應
// 哪一條）。整個函式每次都會重新從資料庫抓一次最新的合併清單（跟既有的
// 新增／刪除操作完全同一套模式），editingId 只是額外告訴 noteItem() 要把
// 哪一張卡片換成編輯狀態，取消編輯不需要另外寫回資料庫，直接重繪回唯讀
// 狀態即可。
// onQuoteAdded：合併後這裡也接手了原本「閱讀後輸出」選取文字存成佳句的
// 功能（見下面 attachSelectionToolbar）——存完一句佳句要通知外層
// （bookDetail.js 的 refreshQuotesTab）同步更新「佳句摘錄」分頁，做法完全
// 沿用 outputs.js 原本 renderReflections() 的那一套。
export async function renderPersonalNotes(container, bookId, { editingId = null, onQuoteAdded } = {}) {
  // 這個函式在新增／刪除／編輯筆記時會重新呼叫自己好幾次，每次都整個重繪
  // DOM——先清掉上一次殘留的 guardUnsavedChanges() 監聽器，不然它還讀著
  // 已經被換掉的舊輸入框內容，可能一路累加、卡在假警報（同一個成因跟
  // bookList.js 的 inline-status-popover 都處理過的問題一樣）。
  container._unsavedGuardDestroy?.();
  // 批量選取合併狀態：同一個 #notes-section 容器在新增／刪除／編輯筆記時
  // 會被這個函式重新呼叫自己好幾次（每次都整個重繪 DOM），狀態要存在
  // container 本身上才能跨這些重繪存活，跟上面 _unsavedGuardDestroy 是
  // 同一個道理。離開這本書的詳情頁會拿到全新的 #notes-section 元素，
  // 自然重置，不需要另外清理。
  if (!container._noteBatchState) {
    container._noteBatchState = { active: false, selectedIds: new Set() };
  }
  const batchState = container._noteBatchState;

  // 新心得草稿：刪除／編輯／合併其他筆記都會呼叫這個函式重新整個重繪，連帶
  // 把「新增筆記」輸入框整個換成全新的空白 <textarea>——這跟使用者「正在
  // 寫新心得、順手刪掉一則舊筆記」這個動作完全無關，卻會把他還沒送出的
  // 內容一起清掉（實測抓到的真實資料遺失案例）。草稿存在 container 本身
  // 上才能跨這些重繪存活，只有真的送出成功才清空，道理跟上面
  // _noteBatchState 一樣。
  if (container._noteDraftText === undefined) {
    container._noteDraftText = '';
  }

  const [notes, reflections, motivations] = await Promise.all([
    getNotesForBook(bookId),
    getLegacyReflectionsForBook(bookId),
    getLegacyMotivationsForBook(bookId),
  ]);
  const merged = [...notes, ...reflections, ...motivations].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

  // 舊 outputs 心得／動機沒有行內編輯能力，合併功能只認「快速筆記」這批，
  // 批量選取勾選框也只會出現在這批卡片上（見 noteItem()）。
  batchState.selectedIds.forEach((id) => {
    if (!notes.some((n) => n.id === id)) batchState.selectedIds.delete(id);
  });

  function renderItem(item) {
    if (item._source === 'notes') return noteItem(item, item.id === editingId, batchState.active, batchState.selectedIds.has(item.id));
    if (item._kind === 'motivation') return renderLegacyMotivationItem(item);
    return renderLegacyReflectionItem(item);
  }

  // 「同一天寫了好幾段，結果存成好幾則零碎筆記」是實測抓到的真實使用痛點
  // ——使用者一段一段寫、一段一段按儲存，回頭想整理修正的時候，內容被切
  // 得七零八落，沒有辦法當成一篇文章整體編輯。批量選取只有兩則以上筆記
  // 時才有意義，不滿兩則就不顯示這排工具列。
  const canBatch = notes.length >= 2;

  container.innerHTML = `
    <div class="notes-section">
      <h4 class="section-heading icon-heading">${ICON_NOTEBOOK}閱讀心得</h4>
      <form id="note-form" class="book-form">
        <label>想到什麼就先寫下來，之後再整理
          <textarea name="text" rows="8" placeholder="例如：這裡提到榮格，感覺跟之前看的那本書有關"></textarea>
        </label>
        <p class="hashtag-hint">${ICON_LIGHTBULB}提示：內文中輸入 #標籤名稱（例如 #心理學），系統將自動分類並串聯相關書籍內容。</p>
        <div class="form-actions">
          <button type="submit" class="btn btn-primary">儲存</button>
        </div>
      </form>
      ${canBatch ? `
      <div class="notes-batch-bar">
        <label>
          <input type="checkbox" id="notes-batch-toggle" ${batchState.active ? 'checked' : ''}>
          批量選取，合併成一則
        </label>
        ${batchState.active ? `
          <span class="notes-batch-count">已選 ${batchState.selectedIds.size} 則</span>
          <button type="button" class="btn btn-primary" id="notes-batch-merge" ${batchState.selectedIds.size < 2 ? 'disabled' : ''}>合併選取的筆記</button>
        ` : ''}
      </div>
      ` : ''}
      <div class="output-list">
        ${merged.length === 0 ? '<p class="empty">還沒有任何筆記。</p>' : merged.map(renderItem).join('')}
      </div>
    </div>
  `;

  const form = container.querySelector('#note-form');
  const textarea = form.elements.text;
  textarea.value = container._noteDraftText;

  // 未儲存內容離開防護（Unsaved Changes Guard）：打了字卻還沒按「儲存」就想
  // 關分頁／重新整理／換網址，跳出瀏覽器原生的離開提醒。
  let isDirty = textarea.value.trim() !== '';
  textarea.addEventListener('input', () => {
    container._noteDraftText = textarea.value;
    isDirty = textarea.value.trim() !== '';
  });
  container._unsavedGuardDestroy = guardUnsavedChanges(() => isDirty);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = textarea.value.trim();
    if (!text) return;
    const submitBtn = form.querySelector('button[type="submit"]');
    const originalLabel = submitBtn.textContent;
    submitBtn.disabled = true;
    submitBtn.textContent = '儲存中…';
    try {
      await DB.add('notes', { bookId, text });
      isDirty = false;
      container._noteDraftText = '';
      await renderPersonalNotes(container, bookId, { onQuoteAdded });
    } catch (error) {
      // 不包 try/catch 的話，DB.add() 丟出的例外只會變成主控台看不見的
      // unhandled rejection，畫面上按鈕停在「儲存中…」動彈不得，使用者
      // 只會覺得「這個功能是不是壞了」，沒有線索可以回報——跟 graph.js
      // showPersonPanel() 存檔失敗時的處理是同一套做法：Toast 直接顯示
      // 錯誤內容本身（十之八九是雲端資料表欄位對不上、或網路問題），
      // 不是「請稍後再試一次」這種空泛訊息，同時保留使用者剛打的文字，
      // 不清空輸入框、不重繪，讓他改完直接再按一次儲存。
      showToast(`儲存失敗：${error?.message || String(error)}`, 6000);
      console.error('[Marginalia 閱讀心得] 新增筆記失敗：', error);
      submitBtn.disabled = false;
      submitBtn.textContent = originalLabel;
    }
  });

  textarea.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      form.requestSubmit();
    }
  });

  // 批量選取合併：開關本身切換就要整個重繪（卡片要多出/收起勾選框），
  // 但「勾選某一則」只是更新 Set＋這排工具列上的計數字／合併按鈕
  // disabled 狀態，不需要整個重繪整份清單——不然每點一次勾選框，畫面
  // 就要整個重新渲染一次，容易感覺跳動，也沒有必要。
  const notesBatchToggle = container.querySelector('#notes-batch-toggle');
  notesBatchToggle?.addEventListener('change', () => {
    batchState.active = notesBatchToggle.checked;
    if (!batchState.active) batchState.selectedIds.clear();
    renderPersonalNotes(container, bookId, { onQuoteAdded });
  });

  function refreshNotesBatchBar() {
    const countEl = container.querySelector('.notes-batch-count');
    const mergeBtn = container.querySelector('#notes-batch-merge');
    if (countEl) countEl.textContent = `已選 ${batchState.selectedIds.size} 則`;
    if (mergeBtn) mergeBtn.disabled = batchState.selectedIds.size < 2;
  }

  container.querySelectorAll('.note-batch-checkbox').forEach((checkbox) => {
    checkbox.addEventListener('change', () => {
      const id = Number(checkbox.dataset.id);
      if (checkbox.checked) batchState.selectedIds.add(id);
      else batchState.selectedIds.delete(id);
      refreshNotesBatchBar();
    });
  });

  // 合併：把選取的幾則筆記依寫下的先後順序（createdAt 由舊到新）接成一篇，
  // 段落間留一行空白——這樣讀起來還是像同一天陸續寫下來的連貫內容，不是
  // 把零碎句子硬黏在一起。合併完立刻用 editingId 直接把新的這一則切進
  // 編輯模式，使用者可以馬上動手「統一修正」文字，不用合併完還要自己
  // 再點一次編輯。原本被選取的幾則合併成功後就地刪除，不留重複內容。
  container.querySelector('#notes-batch-merge')?.addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    const selectedNotes = notes
      .filter((n) => batchState.selectedIds.has(n.id))
      .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
    if (selectedNotes.length < 2) return;
    const confirmed = await confirmModal({
      title: `確定要合併這 ${selectedNotes.length} 則筆記嗎？`,
      message: '合併後會變成一則新筆記，可以直接接著編輯內容；原本選取的這幾則合併後就會被刪除，此動作無法復原。',
      confirmText: '合併',
      cancelText: '取消',
      danger: true,
    });
    if (!confirmed) return;
    btn.disabled = true;
    btn.textContent = '合併中…';
    try {
      const mergedText = selectedNotes.map((n) => n.text).join('\n\n');
      const newId = await DB.add('notes', { bookId, text: mergedText });
      for (const note of selectedNotes) {
        await DB.remove('notes', note.id);
      }
      batchState.active = false;
      batchState.selectedIds.clear();
      showToast(`已合併 ${selectedNotes.length} 則筆記，可以繼續修改內容`);
      await renderPersonalNotes(container, bookId, { editingId: newId, onQuoteAdded });
    } catch (error) {
      showToast(`合併失敗：${error?.message || String(error)}`, 6000);
      console.error('[Marginalia 閱讀心得] 合併筆記失敗：', error);
      btn.disabled = false;
      btn.textContent = '合併選取的筆記';
    }
  });

  // 刪除：notes／舊 outputs 兩種來源共用同一顆 .output-delete 按鈕，靠
  // data-source 決定要對哪張表下 DB.remove，不用另外寫兩套幾乎一樣的邏輯。
  container.querySelectorAll('.output-delete').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const confirmed = await confirmModal({
        title: '確定要刪除嗎？',
        message: '這則筆記刪除後無法復原。',
        confirmText: '確認刪除',
        cancelText: '取消',
        danger: true,
      });
      if (!confirmed) return;
      btn.disabled = true;
      try {
        await DB.remove(btn.dataset.source, Number(btn.dataset.id));
        await renderPersonalNotes(container, bookId, { onQuoteAdded });
      } catch (error) {
        showToast(`刪除失敗：${error?.message || String(error)}`, 6000);
        console.error('[Marginalia 閱讀心得] 刪除失敗：', error);
        btn.disabled = false;
      }
    });
  });

  // 行內編輯／日期調整：只有 notes 來源的項目才有 .output-edit 按鈕（見
  // noteItem()），舊 outputs 心得項目沒有這幾個 class，底下這幾段
  // querySelectorAll 自然不會選到，不用另外判斷來源。
  container.querySelectorAll('.output-edit').forEach((btn) => {
    btn.addEventListener('click', () => {
      renderPersonalNotes(container, bookId, { editingId: Number(btn.dataset.id), onQuoteAdded });
    });
  });

  container.querySelectorAll('.output-cancel-edit').forEach((btn) => {
    btn.addEventListener('click', () => {
      renderPersonalNotes(container, bookId, { onQuoteAdded });
    });
  });

  // 編輯狀態的「儲存」：加 Loading 狀態防止重複點擊、失敗時明確提示——
  // 這裡曾經直接 await DB.update() 沒包 try/catch，一旦更新失敗（例如
  // 雲端帳號網路不穩、或 RLS/欄位不對），例外會變成主控台看不見的
  // unhandled rejection，畫面卡在編輯狀態、按鈕看起來像沒反應，使用者
  // 感覺「儲存按了沒用」，卻沒有任何線索可以回報——這正是「靜默失敗」。
  // 跟 graph.js showPersonPanel() 存檔失敗時的處理同一套做法：按鈕先鎖住
  // 顯示「儲存中…」防止手癢連點兩次觸發兩次更新，成功才 Toast＋退出編輯
  // 模式，失敗則 Toast 顯示錯誤內容本身＋主控台留完整紀錄，並解鎖按鈕、
  // 保留使用者剛才修改的文字（不清空、不強制退出編輯），讓他能直接重試。
  container.querySelectorAll('.output-save-edit').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.id);
      const note = notes.find((n) => n.id === id);
      const editTextarea = container.querySelector(`.output-item[data-id="${id}"] .output-edit-textarea`);
      const newText = editTextarea.value.trim();
      if (!newText) {
        showToast('筆記內容不能是空的');
        return;
      }
      const cancelBtn = container.querySelector(`.output-item[data-id="${id}"] .output-cancel-edit`);
      const originalLabel = btn.textContent;
      btn.disabled = true;
      btn.textContent = '儲存中…';
      if (cancelBtn) cancelBtn.disabled = true;
      try {
        // note 是從 getNotesForBook() 撈出來的 notes 陣列裡找到的，那個陣列
        // 本身為了合併清單渲染／判斷來源，每一筆都額外多貼了一個 _source:
        // 'notes' 標記（見該函式的說明）——這個標記只是畫面渲染用的旗標，
        // 不是 notes 資料表真正的欄位，這裡要排除掉，不能整包 { ...note }
        // 送進 DB.update()。
        //
        // updatedAt 也要整個拿掉，不是排除——這是這次真正的根因。這一行
        // 從很早以前加入行內編輯功能的那個 commit 起就一直長這樣：
        // { ...note, text: newText, updatedAt: new Date().toISOString() }，
        // 但對照 supabase/schema.sql，notes 資料表的欄位只有
        // id／user_id／bookId／text／createdAt，從來就沒有 updatedAt 這一
        // 欄（reading_records 表才有 updatedAt，兩張表結構不一樣，不能
        // 套用同一份假設）。本機 IndexedDB 的 LocalDB.update() 用 put()
        // 整包物件覆蓋，多寫一個不存在 schema 概念的欄位不會報錯，這個
        // bug 因此在本機模式下完全測不出來，只有真的打到 Supabase 才會
        // 用「Could not find the 'updatedAt' column of 'notes' in the
        // schema cache」這種訊息炸開——這也是為什麼修掉 _source 那一輪
        // 之後，使用者回報「新增筆記可以存、但編輯已有的筆記還是存不了」：
        // _source／updatedAt 是兩個各自獨立、剛好疊在同一個 payload 裡的
        // 無效欄位，Supabase 一次只回報其中一個，修掉先報的那個之後，
        // 第二個才輪到被看見，不是同一個問題修了兩次。
        const { _source, ...noteFields } = note;
        await DB.update('notes', { ...noteFields, text: newText });
        showToast('閱讀心得已儲存');
        await renderPersonalNotes(container, bookId, { onQuoteAdded });
      } catch (error) {
        showToast(`儲存失敗：${error?.message || String(error)}`, 6000);
        console.error('[Marginalia 閱讀心得] 更新筆記失敗：', error);
        btn.disabled = false;
        btn.textContent = originalLabel;
        if (cancelBtn) cancelBtn.disabled = false;
      }
    });
  });

  // 編輯欄位快捷鍵跟上面「新增筆記」的主輸入框同一套習慣：Cmd/Ctrl+Enter
  // 直接送出儲存，額外加 Esc 取消編輯（純粹方便，不用另外去點小小的取消
  // 按鈕），只在編輯狀態的 textarea 上生效。
  const editTextareaEl = container.querySelector('.output-edit-textarea');
  if (editTextareaEl) {
    editTextareaEl.focus();
    editTextareaEl.setSelectionRange(editTextareaEl.value.length, editTextareaEl.value.length);
    editTextareaEl.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        container.querySelector('.output-save-edit').click();
      } else if (event.key === 'Escape') {
        container.querySelector('.output-cancel-edit').click();
      }
    });
  }

  // 日期只有舊 outputs 心得項目才有（見 renderLegacyReflectionItem），
  // 沿用它原本存在 outputs 表的行為，改了直接寫回 outputs，不動 notes。
  container.querySelectorAll('.output-date-input').forEach((input) => {
    input.addEventListener('change', async () => {
      const id = Number(input.dataset.id);
      const item = reflections.find((r) => r.id === id);
      if (!item) return;
      // item 來自 getLegacyReflectionsForBook()，跟上面 .output-save-edit
      // 的 note 是同一種情況——那個函式為了合併清單渲染多貼了 _source／
      // _kind 兩個純畫面用的標記（不是 outputs 資料表真正的欄位），
      // 一起被 { ...item } 整包送進 DB.update() 的話，登入雲端帳號時
      // Supabase 會因為找不到這兩個欄位直接報錯、更新失敗（跟 _source
      // 導致 notes 更新失敗是同一種根因，這裡一併修掉，不留同一顆地雷）。
      const { _source, _kind, ...itemFields } = item;
      try {
        await DB.update('outputs', { ...itemFields, date: input.value });
        showToast('日期已更新');
      } catch (error) {
        showToast(`更新失敗：${error?.message || String(error)}`, 6000);
        console.error('[Marginalia 閱讀心得] 更新心得日期失敗：', error);
        input.value = item.date || '';
      }
    });
  });

  // 選取已儲存的筆記／心得文字時跳出懸浮工具列（高亮／朗讀／複製），沿用
  // outputs.js 原本「閱讀後輸出」就有的功能——合併後 notes 來源的內容也
  // 一併擁有這個能力，不是只有舊心得才能劃線存成佳句。「高亮」在這裡的
  // 意思是把選到的句子存成一句新的佳句摘錄，沿用 quotes.js 既有的資料結構，
  // 不是畫面上疊一層存不下來的顏色。
  const outputListEl = container.querySelector('.output-list');
  attachSelectionToolbar(outputListEl, {
    onHighlight: async (selectedText) => {
      await DB.add('quotes', { bookId, content: selectedText });
      showToast('已加入佳句摘錄');
      // 存完立刻讓「佳句摘錄」分頁的數量／列表同步更新，不用使用者自己重新
      // 整理整頁才看得到剛剛存的這句——見 bookDetail.js 的 refreshQuotesTab() 說明。
      await onQuoteAdded?.();
    },
  });
}

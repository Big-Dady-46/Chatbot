/**
 * RAG (Retrieval-Augmented Generation) Chatbot Widget - Left Side
 * - Mirrors the right-side AddizTech chatbot UI cleanly on the bottom-left
 * - Upload PDFs, text/markdown/CSV/JSON files, and images (drag & drop or picker)
 * - Client-side chunking + TF-IDF / bigram / word-boundary filename retrieval
 * - Multimodal image support via Gemini Vision (OCR indexing + direct visual Q&A)
 * - Strictly grounded: answers ONLY from your uploaded files/images with citations
 */

(function () {
  'use strict';

  const STORAGE_KEY = 'rag_kb_store_v1';
  const MAX_CHUNK_SIZE = 550;
  const CHUNK_OVERLAP = 90;
  const TOP_K_CHUNKS = 6;
  const MAX_IMAGES_IN_QUERY = 3;

  // API keys are entered once by the user via the Settings (⚙️) button and saved in localStorage
  // (Kept completely separate from the right-side chatbot's storage keys)
  const RAG_GROQ_KEY_STORAGE = 'rag_groq_key';
  const RAG_GEMINI_KEY_STORAGE = 'rag_gemini_key';
  let lastApiErrorStatus = 0;

  const STOP_WORDS = new Set([
    'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
    'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from', 'about',
    'as', 'into', 'like', 'through', 'after', 'over', 'between', 'out',
    'against', 'during', 'without', 'before', 'under', 'around', 'among',
    'and', 'or', 'but', 'if', 'while', 'that', 'this', 'these', 'those',
    'what', 'which', 'who', 'whom', 'whose', 'where', 'when', 'why', 'how',
    'can', 'could', 'will', 'would', 'should', 'do', 'does', 'did', 'have',
    'has', 'had', 'me', 'my', 'mine', 'you', 'your', 'yours', 'it', 'its',
    'we', 'our', 'they', 'their', 'please', 'tell', 'show', 'give', 'explain',
    // Common Roman Urdu stop words
    'kya', 'kia', 'hai', 'hain', 'ka', 'ki', 'ke', 'ko', 'se', 'par', 'pe',
    'mein', 'mai', 'ma', 'bhi', 'aur', 'or', 'ya', 'ye', 'yeh', 'wo', 'woh',
    'mujhe', 'batao', 'bata', 'batain', 'kaise', 'kese', 'kahan', 'konsa',
    'kitna', 'kitne', 'aik', 'ek', 'bhai', 'yar', 'is', 'us', 'karo', 'karein'
  ]);

  const NOT_FOUND_MESSAGE =
    'I could not find this information in your uploaded documents or images. Please upload a relevant file or ask about content inside your current sources.';

  const RAG_SYSTEM_PROMPT = `You are a strict RAG (Retrieval-Augmented Generation) Document & Image Assistant.

CRITICAL GROUNDING RULES — FOLLOW WITHOUT EXCEPTION:
1. Answer ONLY using facts explicitly present in the provided <CONTEXT> excerpts and attached uploaded images.
2. NEVER use outside knowledge, prior memory, or guesses. Do NOT hallucinate, extrapolate, or invent missing details.
3. If the answer is NOT directly supported by the provided <CONTEXT> or attached images, reply with:
   "${NOT_FOUND_MESSAGE}"
4. You understand English, Roman Urdu, Urdu, and Hindi questions, but ALWAYS reply clearly in fluent English.
5. Keep answers concise, structured, and easy to read on mobile.
6. Whenever possible, mention the exact source filename (and page number if available) inline.`;

  // State
  let documents = []; // [{ id, name, type, mimeType, size, status, error, chunks: [{text, page, idx}], dataUrl?, pageCount?, createdAt }]
  let conversationHistory = [];
  let pdfJsPromise = null;
  let storageWarningShown = false;
  let kbVersion = 0; // Guards against stale in-flight answers after file deletion/clear

  // Lightweight domain-neutral synonym groups to improve retrieval recall
  // (still strictly grounded: AI only sees actual retrieved text excerpts)
  const SYNONYM_GROUPS = [
    ['refund', 'moneyback', 'money', 'return', 'returns', 'wapsi', 'reimburse', 'reimbursement', 'chargeback'],
    ['price', 'prices', 'pricing', 'cost', 'costs', 'rate', 'rates', 'fee', 'fees', 'charge', 'charges', 'amount', 'total', 'kiraya', 'qeemat', 'kimat'],
    ['hours', 'hour', 'timing', 'timings', 'schedule', 'open', 'close', 'opening', 'closing', 'waqt'],
    ['address', 'location', 'branch', 'office', 'located', 'place', 'city', 'kahan', 'pata'],
    ['contact', 'email', 'phone', 'number', 'call', 'reach', 'support', 'rabta'],
    ['salary', 'pay', 'wage', 'wages', 'compensation', 'income', 'tankhwa'],
    ['deadline', 'due', 'date', 'expire', 'expiry', 'expiration', 'timeframe', 'days', 'period', 'kab'],
    ['discount', 'offer', 'promo', 'coupon', 'deal', 'sale'],
    ['warranty', 'guarantee', 'guarantees', 'covered', 'coverage']
  ];

  const SYNONYM_MAP = {};
  for (const group of SYNONYM_GROUPS) {
    for (const word of group) {
      SYNONYM_MAP[word] = group.filter(w => w !== word);
    }
  }

  // =========================================================================
  // Persistence
  // =========================================================================

  function loadStore() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        documents = parsed.filter(d => d && d.id && d.name);
      }
    } catch (e) {
      documents = [];
    }
  }

  function saveStore() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(documents));
      storageWarningShown = false;
      updateStorageNotice(false);
    } catch (e) {
      updateStorageNotice(true);
      if (!storageWarningShown) {
        storageWarningShown = true;
        addMessage(
          'Browser storage limit reached (~5 MB). Newly uploaded files will work for this session, but may not persist after refreshing the page.',
          false,
          { silentHistory: true }
        );
      }
    }
  }

  function updateStorageNotice(isFull) {
    const noteEl = document.getElementById('rag-kb-footer-note');
    if (!noteEl) return;
    if (isFull) {
      noteEl.textContent = 'Storage full (~5 MB): extra files stay in memory until refresh.';
      noteEl.classList.add('warning');
    } else {
      noteEl.textContent = 'Answers are strictly grounded in the sources listed above.';
      noteEl.classList.remove('warning');
    }
  }

  // =========================================================================
  // Utilities
  // =========================================================================

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function escapeRegex(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function renderMarkdown(text) {
    if (!text) return '';

    // 1. Escape all HTML first (prevents XSS)
    let html = escapeHtml(text);

    // 2. Protect fenced code blocks (```lang\n...\n```) before inline processing
    const blockCodeTokens = [];
    html = html.replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, (_, code) => {
      const idx = blockCodeTokens.length;
      blockCodeTokens.push(`<pre><code>${code.replace(/\n$/, '')}</code></pre>`);
      return `\n\u0000BLOCKCODE_${idx}\u0000\n`;
    });

    // 3. Protect inline code spans so *, _, # inside code are never mutated
    const codeTokens = [];
    html = html.replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = codeTokens.length;
      codeTokens.push(`<code>${code}</code>`);
      return `\u0000CODE_${idx}\u0000`;
    });

    // 4. Process line-by-line for headings, unordered lists, ordered lists, code blocks, paragraphs
    const lines = html.split('\n');
    const blocks = [];
    let listType = null; // 'ul' | 'ol' | null
    let listItems = [];
    let paraLines = [];

    function flushList() {
      if (!listType) return;
      blocks.push(`<${listType}>${listItems.map(li => `<li>${li}</li>`).join('')}</${listType}>`);
      listType = null;
      listItems = [];
    }

    function flushPara() {
      if (!paraLines.length) return;
      blocks.push(`<p>${paraLines.join('<br/>')}</p>`);
      paraLines = [];
    }

    function formatInline(str) {
      let s = str;
      // Safe markdown links (http/https only)
      s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
      // Bold
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      // Italic
      s = s.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>');
      return s;
    }

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();

      if (!trimmed) {
        flushList();
        flushPara();
        continue;
      }

      if (/^\u0000BLOCKCODE_\d+\u0000$/.test(trimmed)) {
        flushList();
        flushPara();
        blocks.push(trimmed);
        continue;
      }

      const headingMatch = trimmed.match(/^(#{1,3})\s+(.*)$/);
      if (headingMatch) {
        flushList();
        flushPara();
        blocks.push(`<p class="rag-md-heading"><strong>${formatInline(headingMatch[2])}</strong></p>`);
        continue;
      }

      const ulMatch = trimmed.match(/^[-•*]\s+(.*)$/);
      if (ulMatch) {
        flushPara();
        if (listType !== 'ul') {
          flushList();
          listType = 'ul';
        }
        listItems.push(formatInline(ulMatch[1]));
        continue;
      }

      const olMatch = trimmed.match(/^\d+\.\s+(.*)$/);
      if (olMatch) {
        flushPara();
        if (listType !== 'ol') {
          flushList();
          listType = 'ol';
        }
        listItems.push(formatInline(olMatch[1]));
        continue;
      }

      flushList();
      paraLines.push(formatInline(trimmed));
    }

    flushList();
    flushPara();

    let output = blocks.join('');

    // 5. Restore protected inline code spans & fenced code blocks
    output = output.replace(/\u0000CODE_(\d+)\u0000/g, (_, idx) => codeTokens[Number(idx)] || '');
    output = output.replace(/\u0000BLOCKCODE_(\d+)\u0000/g, (_, idx) => blockCodeTokens[Number(idx)] || '');

    return output;
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function getExtension(name) {
    const idx = name.lastIndexOf('.');
    return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
  }

  function uid() {
    return 'doc_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  function getGeminiKey() {
    return (localStorage.getItem(RAG_GEMINI_KEY_STORAGE) || '').trim();
  }

  function getGroqKey() {
    return (localStorage.getItem(RAG_GROQ_KEY_STORAGE) || '').trim();
  }

  function buildCleanHistory(maxMessages = 4) {
    // Exclude the latest user prompt (already appended by addMessage) so we don't duplicate it
    const past = conversationHistory.slice(0, -1).filter(m => m && m.text && m.text.trim()).slice(-maxMessages);
    const cleaned = [];
    let lastRole = null;

    for (const msg of past) {
      const role = msg.isUser ? 'user' : 'model';
      if (role === lastRole) continue;
      cleaned.push({ role, text: msg.text });
      lastRole = role;
    }

    // Gemini strictly requires the first turn in contents to be 'user'
    while (cleaned.length > 0 && cleaned[0].role !== 'user') {
      cleaned.shift();
    }

    // Ensure the turn right before our new user prompt is 'model'
    if (cleaned.length > 0 && cleaned[cleaned.length - 1].role === 'user') {
      cleaned.pop();
    }

    return cleaned;
  }

  // =========================================================================
  // Text Chunking & Tokenization
  // =========================================================================

  function chunkText(text, page = null) {
    const clean = (text || '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
    if (!clean) return [];

    const chunks = [];
    let start = 0;
    let idx = 1;

    while (start < clean.length) {
      let end = Math.min(start + MAX_CHUNK_SIZE, clean.length);

      if (end < clean.length) {
        const windowText = clean.slice(start, end);
        const paraBreak = windowText.lastIndexOf('\n\n');
        const sentBreak = Math.max(
          windowText.lastIndexOf('. '),
          windowText.lastIndexOf('? '),
          windowText.lastIndexOf('! '),
          windowText.lastIndexOf('\n')
        );
        const wordBreak = windowText.lastIndexOf(' ');

        if (paraBreak > MAX_CHUNK_SIZE * 0.5) {
          end = start + paraBreak + 2;
        } else if (sentBreak > MAX_CHUNK_SIZE * 0.5) {
          end = start + sentBreak + 1;
        } else if (wordBreak > MAX_CHUNK_SIZE * 0.5) {
          end = start + wordBreak + 1;
        }
      }

      const slice = clean.slice(start, end).trim();
      if (slice.length > 0) {
        chunks.push({ text: slice, page, idx: idx++ });
      }

      if (end >= clean.length) break;
      start = Math.max(end - CHUNK_OVERLAP, start + 1);
    }

    return chunks;
  }

  function tokenize(text) {
    return (text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\u0600-\u06ff\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length >= 2 && !STOP_WORDS.has(w));
  }

  function getBigrams(tokens) {
    const pairs = [];
    for (let i = 0; i < tokens.length - 1; i++) {
      pairs.push(`${tokens[i]}_${tokens[i + 1]}`);
    }
    return pairs;
  }

  function queryMentionsFile(qLower, fileName) {
    const full = (fileName || '').toLowerCase();
    const base = full.replace(/\.[^.]+$/, '');
    const spacedBase = base.replace(/[-_]+/g, ' ').trim();
    const candidates = [full, base, spacedBase];

    for (const cand of candidates) {
      if (cand.length >= 3 && new RegExp(`(?:^|[^a-z0-9])${escapeRegex(cand)}(?:$|[^a-z0-9])`, 'i').test(qLower)) {
        return true;
      }
    }
    return false;
  }

  function buildDisplayNames(indexedDocs) {
    const nameCounts = {};
    for (const d of indexedDocs) {
      nameCounts[d.name] = (nameCounts[d.name] || 0) + 1;
    }
    const nameSeen = {};
    const displayMap = {};
    for (const d of indexedDocs) {
      nameSeen[d.name] = (nameSeen[d.name] || 0) + 1;
      displayMap[d.id] = nameCounts[d.name] > 1 ? `${d.name} (${nameSeen[d.name]})` : d.name;
    }
    return displayMap;
  }

  // =========================================================================
  // Retrieval Engine (TF-IDF + Bigram + Synonym Expansion + Word-Boundary Boost)
  // =========================================================================

  function retrieveRelevant(query) {
    const indexedDocs = documents.filter(d => d.status === 'indexed');
    const displayMap = buildDisplayNames(indexedDocs);
    const allChunks = [];

    for (const doc of indexedDocs) {
      const displayName = displayMap[doc.id] || doc.name;
      for (const chunk of doc.chunks || []) {
        allChunks.push({
          docId: doc.id,
          docName: doc.name,
          displayName,
          docType: doc.type,
          page: chunk.page,
          idx: chunk.idx,
          text: chunk.text
        });
      }
    }

    const qTokens = tokenize(query);
    const qBigrams = new Set(getBigrams(qTokens));
    const qUnique = new Set(qTokens);
    const qLower = query.toLowerCase();

    // Soft synonym expansion (lower weight than exact keyword match)
    const qSynonyms = new Set();
    for (const qt of qUnique) {
      const syns = SYNONYM_MAP[qt];
      if (syns) {
        for (const s of syns) {
          if (!qUnique.has(s)) qSynonyms.add(s);
        }
      }
    }

    const isSummaryQuery = /(summari[sz]e|summary|overview|khulasa|explain this|what is inside|what'?s in|read this|contents? of)/i.test(qLower);
    const isImageQuery = /(image|photo|pic|picture|screenshot|diagram|chart|receipt|tasweer)/i.test(qLower);
    const imageDocs = indexedDocs
      .filter(d => d.type === 'image' && d.dataUrl)
      .map(d => ({ ...d, displayName: displayMap[d.id] || d.name }));

    if (allChunks.length === 0) {
      return {
        chunks: [],
        images: imageDocs.slice(0, MAX_IMAGES_IN_QUERY),
        hasMatch: imageDocs.length > 0
      };
    }

    const df = {};
    const chunkTokensList = allChunks.map(ch => {
      const toks = tokenize(`${ch.docName} ${ch.text}`);
      const seen = new Set(toks);
      for (const t of seen) df[t] = (df[t] || 0) + 1;
      return toks;
    });

    const N = allChunks.length;
    const scored = allChunks.map((ch, i) => {
      const toks = chunkTokensList[i];
      const freq = {};
      for (const t of toks) freq[t] = (freq[t] || 0) + 1;

      let score = 0;
      for (const qt of qUnique) {
        if (freq[qt]) {
          const idf = Math.log((N + 1) / ((df[qt] || 1) + 0.5)) + 1;
          score += (1 + Math.log(freq[qt])) * idf;
        } else {
          for (const dt of Object.keys(freq)) {
            if (qt.length >= 4 && (dt.startsWith(qt) || qt.startsWith(dt))) {
              score += 0.45;
              break;
            }
          }
        }
      }

      // Synonym recall boost (weaker than exact matches so exact hits always win)
      for (const syn of qSynonyms) {
        if (freq[syn]) {
          score += 0.85;
        }
      }

      const chBigrams = getBigrams(toks);
      for (const bg of chBigrams) {
        if (qBigrams.has(bg)) score += 2.2;
      }

      // Word-boundary filename boost (prevents "tax" matching "syntax", supports "salary_sheet" -> "salary sheet")
      if (queryMentionsFile(qLower, ch.docName)) {
        score += 4.0;
      }

      return { ...ch, score };
    });

    scored.sort((a, b) => b.score - a.score);

    const matchedChunks = scored.filter(c => c.score > 0).slice(0, TOP_K_CHUNKS);
    let selected = matchedChunks;

    if (isSummaryQuery && selected.length < 3) {
      selected = allChunks.slice(0, TOP_K_CHUNKS).map(c => ({ ...c, score: 1 }));
    }

    // Select relevant images to pass directly to Gemini Vision
    let selectedImages = [];
    if (imageDocs.length > 0) {
      const scoredImgIds = new Set(selected.filter(c => c.docType === 'image').map(c => c.docId));
      const matchedImgs = imageDocs.filter(d => scoredImgIds.has(d.id) || queryMentionsFile(qLower, d.name));
      if (matchedImgs.length > 0) {
        selectedImages = matchedImgs.slice(0, MAX_IMAGES_IN_QUERY);
      } else if ((isSummaryQuery || isImageQuery || imageDocs.length <= MAX_IMAGES_IN_QUERY) && matchedChunks.length === 0) {
        // Attach images when user asks about an image or few images exist
        selectedImages = imageDocs.slice(0, MAX_IMAGES_IN_QUERY);
      } else if (isImageQuery || isSummaryQuery) {
        selectedImages = imageDocs.slice(0, MAX_IMAGES_IN_QUERY);
      }
    }

    const hasMatch = selected.length > 0 || selectedImages.length > 0;

    return { chunks: selected, images: selectedImages, hasMatch };
  }

  // =========================================================================
  // File Parsers (Text, PDF via PDF.js, Images via Gemini Vision OCR)
  // =========================================================================

  function readAsText(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Could not read file text.'));
      reader.readAsText(file);
    });
  }

  function readAsArrayBuffer(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('Could not read file buffer.'));
      reader.readAsArrayBuffer(file);
    });
  }

  function readAsDataURL(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Could not read image.'));
      reader.readAsDataURL(file);
    });
  }

  function compressImage(dataUrl, maxDim = 1280, quality = 0.82) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const ratio = Math.min(maxDim / width, maxDim / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  function loadPdfJs() {
    if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    if (pdfJsPromise) return pdfJsPromise;

    pdfJsPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
      script.async = true;
      script.onload = () => {
        if (window.pdfjsLib) {
          window.pdfjsLib.GlobalWorkerOptions.workerSrc =
            'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
          resolve(window.pdfjsLib);
        } else {
          reject(new Error('PDF.js failed to initialize.'));
        }
      };
      script.onerror = () => reject(new Error('Could not load PDF parser library (check internet connection).'));
      document.head.appendChild(script);
    });

    return pdfJsPromise;
  }

  async function parsePdfFile(file) {
    const pdfjsLib = await loadPdfJs();
    const buffer = await readAsArrayBuffer(file);
    const pdf = await pdfjsLib.getDocument({ data: buffer }).promise;
    const chunks = [];

    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
      const page = await pdf.getPage(pageNum);
      const content = await page.getTextContent();
      const pageText = content.items.map(item => item.str).join(' ').trim();
      if (pageText) {
        chunks.push(...chunkText(pageText, pageNum));
      }
    }

    if (chunks.length === 0) {
      throw new Error('No selectable text found in this PDF (it may be scanned — upload pages as images).');
    }

    return { chunks, pageCount: pdf.numPages };
  }

  async function indexImageWithGemini(base64Data, mimeType, fileName) {
    const key = getGeminiKey();
    if (!key) {
      return `Uploaded image: ${fileName}. (No Gemini Vision key configured; image OCR is disabled right now.)`;
    }
    const models = ['models/gemini-3.5-flash-lite', 'models/gemini-3.5-flash'];
    const prompt = `Extract ALL visible text (OCR), numbers, labels, tables, and key factual details from this uploaded image named "${fileName}". Be precise and factual. Do not invent anything not visible in the image.`;

    for (const model of models) {
      const url = `https://generativelanguage.googleapis.com/v1beta/${model}:generateContent?key=${key}`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 18000);

      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            contents: [{
              role: 'user',
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mimeType, data: base64Data } }
              ]
            }],
            generationConfig: { temperature: 0.1, maxOutputTokens: 700 }
          })
        });
        clearTimeout(timeout);
        if (res.ok) {
          const data = await res.json();
          const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
          if (text) return text;
        }
      } catch (e) {
        clearTimeout(timeout);
      }
    }

    return `Uploaded image: ${fileName}. (Text extraction unavailable right now; image will be sent directly when you ask questions about it.)`;
  }

  // =========================================================================
  // AI Generation (Strictly Grounded RAG)
  // =========================================================================

  function buildContextBlock(chunks) {
    if (!chunks.length) return '(No text excerpts matched.)';
    return chunks.map((ch, i) => {
      const pageTag = ch.page ? ` | Page ${ch.page}` : '';
      return `[Source ${i + 1}: ${ch.displayName || ch.docName}${pageTag} | Chunk #${ch.idx}]\n${ch.text}`;
    }).join('\n\n---\n\n');
  }

  async function callGeminiRAG(query, chunks, images) {
    const key = getGeminiKey();
    if (!key) return null;
    const models = ['models/gemini-3.5-flash-lite', 'models/gemini-3.5-flash'];
    const contextBlock = buildContextBlock(chunks);

    const userParts = [
      {
        text: `<CONTEXT>\n${contextBlock}\n</CONTEXT>\n\nUSER QUESTION: ${query}\n\nRemember: Answer ONLY using the <CONTEXT> above and any attached uploaded images. If the answer is not there, say you could not find it in the uploaded documents/images.`
      }
    ];

    for (const imgDoc of images) {
      if (imgDoc.dataUrl) {
        const commaIdx = imgDoc.dataUrl.indexOf(',');
        if (commaIdx > -1) {
          userParts.push({ text: `[Attached Uploaded Image: ${imgDoc.name}]` });
          userParts.push({
            inline_data: {
              mime_type: imgDoc.mimeType || 'image/jpeg',
              data: imgDoc.dataUrl.slice(commaIdx + 1)
            }
          });
        }
      }
    }

    // Properly ordered history starting strictly with 'user'
    const contents = buildCleanHistory(4).map(h => ({
      role: h.role,
      parts: [{ text: h.text }]
    }));
    contents.push({ role: 'user', parts: userParts });

    for (const model of models) {
      const url = `https://generativelanguage.googleapis.com/v1beta/${model}:generateContent?key=${key}`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 20000);

      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: RAG_SYSTEM_PROMPT }] },
            contents,
            generationConfig: { temperature: 0.15, maxOutputTokens: 520 }
          })
        });
        clearTimeout(timeout);
        if (res.ok) {
          const data = await res.json();
          const answer = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
          if (answer) return answer;
        }
      } catch (e) {
        clearTimeout(timeout);
      }
    }

    return null;
  }

  async function callGroqRAG(query, chunks) {
    if (!chunks.length) return null;
    const key = getGroqKey();
    if (!key) {
      lastApiErrorStatus = 401;
      return null;
    }
    const url = 'https://api.groq.com/openai/v1/chat/completions';
    const contextBlock = buildContextBlock(chunks);
    const models = ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'];

    const messages = [{ role: 'system', content: RAG_SYSTEM_PROMPT }];
    for (const h of buildCleanHistory(4)) {
      messages.push({ role: h.role === 'model' ? 'assistant' : 'user', content: h.text });
    }
    messages.push({
      role: 'user',
      content: `<CONTEXT>\n${contextBlock}\n</CONTEXT>\n\nUSER QUESTION: ${query}\n\nRemember: Answer ONLY using the <CONTEXT> above. If not found, explicitly state it is not in the uploaded documents.`
    });

    for (const model of models) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 14000);

      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${key}`,
            'Content-Type': 'application/json'
          },
          signal: controller.signal,
          body: JSON.stringify({
            model,
            messages,
            max_tokens: 450,
            temperature: 0.15
          })
        });
        clearTimeout(timeout);
        if (res.ok) {
          lastApiErrorStatus = 0;
          const data = await res.json();
          const answer = data.choices?.[0]?.message?.content?.trim();
          if (answer) return answer;
        } else {
          lastApiErrorStatus = res.status;
          if (res.status === 401 || res.status === 403) break;
        }
      } catch (e) {
        clearTimeout(timeout);
      }
    }

    return null;
  }

  function buildCitationList(chunks, images) {
    const seenKeys = new Set();
    const seenImageDocIds = new Set();
    const citations = [];

    for (const ch of chunks) {
      const key = `${ch.docId}::${ch.page || 0}::${ch.idx}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        const name = ch.displayName || ch.docName;
        const label = ch.page ? `${name} · p.${ch.page}` : `${name} · #${ch.idx}`;
        citations.push({ icon: ch.docType === 'image' ? '🖼️' : '📄', label });
        if (ch.docType === 'image') seenImageDocIds.add(ch.docId);
      }
    }

    for (const img of images) {
      if (!seenImageDocIds.has(img.id)) {
        seenImageDocIds.add(img.id);
        citations.push({ icon: '🖼️', label: img.displayName || img.name });
      }
    }

    return citations.slice(0, 6);
  }

  function isListFilesQuery(query) {
    const q = (query || '').trim();
    return /^(?:please\s+)?(?:what|which|list|show(?:\s+me)?|konsi|kya)\s+(?:are\s+)?(?:the\s+|my\s+|all\s+)?(?:uploaded\s+)?(?:files|sources|documents|docs|images|uploads)(?:\s+(?:are\s+uploaded|do\s+you\s+have|have\s+i\s+uploaded|did\s+i\s+upload|hai|hain|upload\s+hain))?\s*[?.!]*$/i.test(q)
      || /^(?:mere\s+pass\s+)?konsi\s+(?:files|documents|images)\s+(?:hain|hai|upload\s+hain)\s*[?.!]*$/i.test(q)
      || /\b(?:uploaded files|my uploaded|list files|list sources|list docs)\b/i.test(q);
  }

  function isNotFoundReply(answer) {
    return /could not find (?:this|the) information|not (?:present|found|mentioned|available|stated) in (?:your|the) (?:uploaded|provided)|do(?:es)? not (?:mention|contain|include|specify)|no information (?:about this )?in (?:your|the) (?:uploaded|provided)/i.test(answer || '');
  }

  async function answerWithRAG(query) {
    const indexedDocs = documents.filter(d => d.status === 'indexed');

    if (indexedDocs.length === 0) {
      return {
        text: 'No files or images are indexed yet. Please upload a PDF, TXT, MD, CSV, JSON, or image first—I will answer **strictly** from your uploaded data.',
        citations: [],
        showUploadBtn: true
      };
    }

    if (isListFilesQuery(query)) {
      const lines = indexedDocs.map(d => {
        const countLabel = d.type === 'image' ? 'image' : `${(d.chunks || []).length} chunks`;
        return `- **${d.name}** (${countLabel})`;
      }).join('\n');
      return {
        text: `Here are your currently indexed sources (${indexedDocs.length}):\n${lines}\n\nAsk any question about them and I will answer strictly from their content.`,
        citations: []
      };
    }

    if (!getGroqKey() && !getGeminiKey()) {
      return {
        text: 'Please click the **⚙️ Settings** icon in the top-right corner of this RAG chat and paste your Groq (or Gemini) API key once. It will stay saved in your browser!',
        citations: []
      };
    }

    const { chunks, images, hasMatch } = retrieveRelevant(query);

    // Strictly refuse to send unrelated chunks when nothing matched
    if (!hasMatch) {
      return {
        text: NOT_FOUND_MESSAGE,
        citations: []
      };
    }

    lastApiErrorStatus = 0;
    const citations = buildCitationList(chunks, images);

    let answer = await callGeminiRAG(query, chunks, images);
    if (!answer) {
      if (chunks.length > 0) {
        answer = await callGroqRAG(query, chunks);
      } else if (images.length > 0) {
        return {
          text: 'Image vision requires a valid Gemini API key (Groq text fallback cannot inspect images directly).',
          citations: []
        };
      }
    }

    if (!answer) {
      if (lastApiErrorStatus === 401 || lastApiErrorStatus === 403) {
        return {
          text: 'Your AI API key is invalid or revoked (HTTP ' + lastApiErrorStatus + '). Please replace it with a valid key and try again.',
          citations: []
        };
      }
      if (lastApiErrorStatus === 429) {
        return {
          text: 'Rate limit reached (HTTP 429). Please wait a few seconds and ask again.',
          citations: []
        };
      }
      return {
        text: "I couldn't reach the AI service right now to analyze your uploaded documents. Please check your internet connection and try again.",
        citations: []
      };
    }

    return {
      text: answer,
      citations: isNotFoundReply(answer) ? [] : citations
    };
  }

  // =========================================================================
  // UI Initialization & Event Handling
  // =========================================================================

  function initRagChatbot() {
    if (document.getElementById('rag-chatbot-widget')) return;

    loadStore();

    const widget = document.createElement('div');
    widget.id = 'rag-chatbot-widget';
    widget.innerHTML = `
      <!-- Left-Side RAG Chat Window -->
      <div class="rag-chat-box open" id="rag-chat-box">
        <!-- Settings Modal -->
        <div class="rag-settings-modal" id="rag-settings-modal">
          <div class="rag-settings-header">
            <h3>RAG API Settings</h3>
            <button class="rag-header-btn" id="rag-btn-settings-close" aria-label="Close Settings">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
                <line x1="18" y1="6" x2="6" y2="18"></line>
                <line x1="6" y1="6" x2="18" y2="18"></line>
              </svg>
            </button>
          </div>
          <div class="rag-settings-body">
            <div class="rag-field-group">
              <label for="rag-groq-key-input">Groq API Key (for PDF / Text RAG)</label>
              <input type="password" id="rag-groq-key-input" placeholder="gsk_..." autocomplete="off" />
              <span class="rag-field-hint">Saved once in your browser (localStorage). Never pushed to GitHub.</span>
            </div>
            <div class="rag-field-group">
              <label for="rag-gemini-key-input">Gemini API Key (Optional — for Image OCR / Vision)</label>
              <input type="password" id="rag-gemini-key-input" placeholder="AIza..." autocomplete="off" />
            </div>
            <button class="rag-btn-save" id="rag-btn-save-settings" type="button">Save API Keys</button>
            <span class="rag-field-hint" id="rag-settings-status" style="font-weight:600;"></span>
          </div>
        </div>

        <!-- Header -->
        <div class="rag-chat-header">
          <div class="rag-header-left">
            <div class="rag-header-icon" title="RAG Document Assistant">
              <svg viewBox="0 0 24 24" fill="none" stroke="#2563eb" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                <polyline points="14 2 14 8 20 8"></polyline>
                <circle cx="11.5" cy="14.5" r="2.5"></circle>
                <line x1="13.5" y1="16.5" x2="16" y2="19"></line>
              </svg>
            </div>
            <div class="rag-header-title">
              <h4>RAG Assistant <span class="rag-badge">RAG</span></h4>
              <span id="rag-header-status">0 sources indexed</span>
            </div>
          </div>
          <div class="rag-header-actions">
            <button class="rag-header-btn" id="rag-btn-kb" title="Manage uploaded files & images" aria-label="Knowledge Base">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
              </svg>
              <span class="rag-file-count-dot" id="rag-file-count-dot">0</span>
            </button>
            <button class="rag-header-btn" id="rag-btn-settings" title="API Key Settings" aria-label="Settings">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="3"></circle>
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
              </svg>
            </button>
            <button class="rag-header-btn" id="rag-btn-minimize" aria-label="Close RAG Chat">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
                <line x1="18" y1="6" x2="6" y2="18"></line>
                <line x1="6" y1="6" x2="18" y2="18"></line>
              </svg>
            </button>
          </div>
        </div>

        <!-- Knowledge Base Overlay Panel -->
        <div class="rag-kb-panel" id="rag-kb-panel">
          <div class="rag-kb-header">
            <h5>Knowledge Base</h5>
            <button class="rag-kb-clear-btn" id="rag-btn-clear-all" type="button">Clear All</button>
          </div>

          <div class="rag-dropzone" id="rag-dropzone">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
              <polyline points="17 8 12 3 7 8"></polyline>
              <line x1="12" y1="3" x2="12" y2="15"></line>
            </svg>
            <div class="rag-dropzone-title">Click or drop files & images here</div>
            <div class="rag-dropzone-sub">PDF, TXT, MD, CSV, JSON, PNG, JPG, WEBP</div>
          </div>

          <div class="rag-kb-list" id="rag-kb-list">
            <div class="rag-kb-empty">No files uploaded yet.<br/>Add documents or images so the AI can answer strictly from them.</div>
          </div>

          <div class="rag-kb-footer-note" id="rag-kb-footer-note">Answers are strictly grounded in the sources listed above.</div>
        </div>

        <!-- Active Sources Strip -->
        <div class="rag-sources-strip" id="rag-sources-strip"></div>

        <!-- Messages Area -->
        <div class="rag-messages-area" id="rag-messages-area">
          <div class="rag-bubble-wrapper bot">
            <div class="rag-bubble">
              <p>Hi! I am your <strong>RAG Assistant</strong>. Upload your PDFs, notes, CSV/JSON files, or images, and I will answer <strong>strictly from your uploaded data</strong> with source citations.</p>
              <button class="rag-quick-upload-btn" id="rag-welcome-upload-btn" type="button">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                  <polyline points="17 8 12 3 7 8"></polyline>
                  <line x1="12" y1="3" x2="12" y2="15"></line>
                </svg>
                Upload files or images
              </button>
            </div>
          </div>
        </div>

        <!-- Input Area -->
        <div class="rag-input-container">
          <div class="rag-input-pill">
            <button class="rag-attach-btn" id="rag-btn-attach" type="button" title="Upload files or images" aria-label="Attach file">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"></path>
              </svg>
            </button>
            <input type="text" class="rag-text-input" id="rag-input" placeholder="Ask about your uploaded data..." autocomplete="off" />
            <button class="rag-send-btn" id="rag-btn-send" aria-label="Send message">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <line x1="12" y1="19" x2="12" y2="5"></line>
                <polyline points="5 12 12 5 19 12"></polyline>
              </svg>
            </button>
          </div>
          <div class="rag-chat-disclaimer">
            <span>Grounded RAG · Replies only from uploaded files & images.</span>
            <button type="button" id="rag-btn-manage-link">Manage knowledge base</button>
          </div>
        </div>

        <!-- Hidden File Input -->
        <input type="file" id="rag-file-input" multiple accept=".pdf,.txt,.md,.csv,.json,.xml,.html,.log,.js,.py,.png,.jpg,.jpeg,.webp,.gif,image/*,application/pdf,text/*" style="display:none" />
      </div>

      <!-- Bottom-Left Floating Launcher Button -->
      <button class="rag-trigger-btn is-active" id="rag-trigger-btn" aria-label="Toggle RAG chat">
        <svg class="icon-open" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
          <polyline points="14 2 14 8 20 8"></polyline>
          <line x1="16" y1="13" x2="8" y2="13"></line>
          <line x1="16" y1="17" x2="8" y2="17"></line>
        </svg>
        <svg class="icon-close" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
          <line x1="18" y1="6" x2="6" y2="18"></line>
          <line x1="6" y1="6" x2="18" y2="18"></line>
        </svg>
      </button>
    `;

    document.body.appendChild(widget);
    attachEvents();
    renderKBUI();
  }

  function renderKBUI() {
    const statusEl = document.getElementById('rag-header-status');
    const countDot = document.getElementById('rag-file-count-dot');
    const kbList = document.getElementById('rag-kb-list');
    const strip = document.getElementById('rag-sources-strip');

    if (!statusEl || !kbList || !strip) return;

    const indexed = documents.filter(d => d.status === 'indexed');
    const totalChunks = indexed.reduce((sum, d) => sum + (d.chunks ? d.chunks.length : 0), 0);

    if (indexed.length === 0) {
      statusEl.textContent = '0 sources indexed • Upload to start';
    } else {
      statusEl.textContent = `${indexed.length} source${indexed.length > 1 ? 's' : ''} • ${totalChunks} chunk${totalChunks !== 1 ? 's' : ''}`;
    }

    if (documents.length > 0) {
      countDot.textContent = String(documents.length);
      countDot.classList.add('visible');
    } else {
      countDot.classList.remove('visible');
    }

    if (indexed.length > 0) {
      strip.innerHTML = indexed.map(d => {
        const icon = d.type === 'image' ? '🖼️' : (d.type === 'pdf' ? '📕' : '📄');
        return `<span class="rag-strip-chip" title="${escapeHtml(d.name)}">${icon} ${escapeHtml(d.name)}</span>`;
      }).join('');
      strip.classList.add('visible');
    } else {
      strip.innerHTML = '';
      strip.classList.remove('visible');
    }

    if (documents.length === 0) {
      kbList.innerHTML = '<div class="rag-kb-empty">No files uploaded yet.<br/>Add documents or images so the AI can answer strictly from them.</div>';
      return;
    }

    kbList.innerHTML = documents.map(doc => {
      const thumbHtml = doc.type === 'image' && doc.dataUrl
        ? `<img class="rag-file-thumb" src="${doc.dataUrl}" alt="${escapeHtml(doc.name)}" />`
        : `<div class="rag-file-icon-box">${escapeHtml((doc.type || getExtension(doc.name) || 'FILE').slice(0, 4))}</div>`;

      let infoText = '';
      let infoClass = '';
      if (doc.status === 'processing') {
        infoText = doc.type === 'image' ? 'Reading image text…' : 'Indexing…';
        infoClass = 'processing';
      } else if (doc.status === 'error') {
        infoText = doc.error || 'Failed to index';
        infoClass = 'error';
      } else {
        const chunkCount = (doc.chunks || []).length;
        const extra = doc.pageCount ? `${doc.pageCount}p · ` : '';
        infoText = `${formatBytes(doc.size)} · ${extra}${chunkCount} chunk${chunkCount !== 1 ? 's' : ''} ready`;
      }

      return `
        <div class="rag-file-item" data-doc-id="${doc.id}">
          ${thumbHtml}
          <div class="rag-file-meta">
            <div class="rag-file-name" title="${escapeHtml(doc.name)}">${escapeHtml(doc.name)}</div>
            <div class="rag-file-info ${infoClass}">${escapeHtml(infoText)}</div>
          </div>
          <button class="rag-file-remove" data-remove-id="${doc.id}" title="Remove file" aria-label="Remove ${escapeHtml(doc.name)}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>
      `;
    }).join('');
  }

  function addMessage(text, isUser = false, options = {}) {
    const messagesArea = document.getElementById('rag-messages-area');
    if (!messagesArea) return;

    const wrapper = document.createElement('div');
    wrapper.className = `rag-bubble-wrapper ${isUser ? 'user' : 'bot'}`;

    const bodyHtml = isUser ? `<p>${escapeHtml(text)}</p>` : renderMarkdown(text);
    const uploadBtnHtml = options.showUploadBtn ? `
      <button class="rag-quick-upload-btn js-inline-upload" type="button">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
          <polyline points="17 8 12 3 7 8"></polyline>
          <line x1="12" y1="3" x2="12" y2="15"></line>
        </svg>
        Upload files or images
      </button>` : '';

    let citationsHtml = '';
    if (!isUser && Array.isArray(options.citations) && options.citations.length > 0) {
      citationsHtml = `<div class="rag-citations">${
        options.citations.map(c => `<span class="rag-citation-chip" title="${escapeHtml(c.label)}">${c.icon} ${escapeHtml(c.label)}</span>`).join('')
      }</div>`;
    }

    wrapper.innerHTML = `
      <div class="rag-bubble">
        ${bodyHtml}
        ${uploadBtnHtml}
      </div>
      ${citationsHtml}
    `;

    messagesArea.appendChild(wrapper);
    messagesArea.scrollTop = messagesArea.scrollHeight;

    if (!options.silentHistory) {
      conversationHistory.push({ text, isUser });
    }
  }

  async function processUploadedFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;

    const addedNames = [];

    for (const file of files) {
      const ext = getExtension(file.name);
      const isImage = file.type.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext);
      const isPdf = file.type === 'application/pdf' || ext === 'pdf';

      const doc = {
        id: uid(),
        name: file.name,
        type: isImage ? 'image' : (isPdf ? 'pdf' : (ext || 'txt')),
        mimeType: file.type || (isImage ? 'image/jpeg' : 'text/plain'),
        size: file.size,
        status: 'processing',
        chunks: [],
        createdAt: Date.now()
      };

      documents.unshift(doc);
      renderKBUI();

      try {
        if (isImage) {
          const rawDataUrl = await readAsDataURL(file);
          const compressed = await compressImage(rawDataUrl, 1280, 0.82);
          doc.dataUrl = compressed;
          doc.mimeType = 'image/jpeg';

          const base64 = compressed.slice(compressed.indexOf(',') + 1);
          const extracted = await indexImageWithGemini(base64, doc.mimeType, file.name);
          doc.chunks = chunkText(extracted);
          doc.status = 'indexed';
        } else if (isPdf) {
          const { chunks, pageCount } = await parsePdfFile(file);
          doc.chunks = chunks;
          doc.pageCount = pageCount;
          doc.status = 'indexed';
        } else {
          const text = await readAsText(file);
          if (!text.trim()) {
            throw new Error('File is empty.');
          }
          doc.chunks = chunkText(text);
          doc.status = 'indexed';
        }
        addedNames.push(`**${file.name}**`);
      } catch (err) {
        doc.status = 'error';
        doc.error = err.message || 'Could not process file.';
      }

      saveStore();
      renderKBUI();
    }

    if (addedNames.length > 0) {
      addMessage(
        `Indexed ${addedNames.join(', ')}. Ask any question and I will answer **only** from your uploaded data.`,
        false,
        { silentHistory: true }
      );
    }
  }

  function attachEvents() {
    const chatBox = document.getElementById('rag-chat-box');
    const triggerBtn = document.getElementById('rag-trigger-btn');
    const minimizeBtn = document.getElementById('rag-btn-minimize');
    const kbBtn = document.getElementById('rag-btn-kb');
    const kbPanel = document.getElementById('rag-kb-panel');
    const settingsBtn = document.getElementById('rag-btn-settings');
    const settingsModal = document.getElementById('rag-settings-modal');
    const settingsCloseBtn = document.getElementById('rag-btn-settings-close');
    const groqKeyInput = document.getElementById('rag-groq-key-input');
    const geminiKeyInput = document.getElementById('rag-gemini-key-input');
    const saveSettingsBtn = document.getElementById('rag-btn-save-settings');
    const settingsStatus = document.getElementById('rag-settings-status');
    const manageLink = document.getElementById('rag-btn-manage-link');
    const clearAllBtn = document.getElementById('rag-btn-clear-all');
    const dropzone = document.getElementById('rag-dropzone');
    const fileInput = document.getElementById('rag-file-input');
    const attachBtn = document.getElementById('rag-btn-attach');
    const welcomeUploadBtn = document.getElementById('rag-welcome-upload-btn');
    const kbList = document.getElementById('rag-kb-list');
    const messagesArea = document.getElementById('rag-messages-area');
    const input = document.getElementById('rag-input');
    const sendBtn = document.getElementById('rag-btn-send');

    function toggleChat() {
      const isOpen = chatBox.classList.toggle('open');
      triggerBtn.classList.toggle('is-active', isOpen);
      if (isOpen) input.focus();
    }

    function toggleKB(forceState) {
      const open = typeof forceState === 'boolean' ? forceState : !kbPanel.classList.contains('active');
      kbPanel.classList.toggle('active', open);
      kbBtn.classList.toggle('active', open);
    }

    triggerBtn.addEventListener('click', toggleChat);
    minimizeBtn.addEventListener('click', toggleChat);
    kbBtn.addEventListener('click', () => toggleKB());
    manageLink.addEventListener('click', () => toggleKB());

    if (settingsBtn && settingsModal) {
      settingsBtn.addEventListener('click', () => {
        groqKeyInput.value = getGroqKey();
        geminiKeyInput.value = getGeminiKey();
        settingsStatus.textContent = '';
        settingsModal.classList.add('active');
      });

      settingsCloseBtn.addEventListener('click', () => {
        settingsModal.classList.remove('active');
      });

      saveSettingsBtn.addEventListener('click', () => {
        const gq = groqKeyInput.value.trim();
        const gm = geminiKeyInput.value.trim();
        if (gq) localStorage.setItem(RAG_GROQ_KEY_STORAGE, gq);
        else localStorage.removeItem(RAG_GROQ_KEY_STORAGE);
        if (gm) localStorage.setItem(RAG_GEMINI_KEY_STORAGE, gm);
        else localStorage.removeItem(RAG_GEMINI_KEY_STORAGE);

        settingsStatus.style.color = '#16a34a';
        settingsStatus.textContent = (gq || gm) ? 'Saved! Your key will stay saved in this browser.' : 'Keys cleared.';
        setTimeout(() => settingsModal.classList.remove('active'), 800);
      });
    }

    attachBtn.addEventListener('click', () => fileInput.click());
    dropzone.addEventListener('click', () => fileInput.click());
    if (welcomeUploadBtn) {
      welcomeUploadBtn.addEventListener('click', () => fileInput.click());
    }

    messagesArea.addEventListener('click', (e) => {
      if (e.target.closest('.js-inline-upload')) {
        fileInput.click();
      }
    });

    fileInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length) {
        processUploadedFiles(e.target.files);
        fileInput.value = '';
      }
    });

    // Remove individual file and reset conversation memory so deleted file isn't recalled
    kbList.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-remove-id]');
      if (!btn) return;
      const id = btn.getAttribute('data-remove-id');
      const removed = documents.find(d => d.id === id);
      documents = documents.filter(d => d.id !== id);
      conversationHistory = [];
      kbVersion += 1;
      saveStore();
      renderKBUI();
      if (removed) {
        addMessage(`Removed **${removed.name}**. Chat context has been reset so future answers only use your remaining sources.`, false, { silentHistory: true });
      }
    });

    clearAllBtn.addEventListener('click', () => {
      if (!documents.length) return;
      documents = [];
      conversationHistory = [];
      kbVersion += 1;
      saveStore();
      renderKBUI();
      addMessage('Cleared all uploaded sources and reset chat context.', false, { silentHistory: true });
    });

    ['dragenter', 'dragover'].forEach(evtName => {
      chatBox.addEventListener(evtName, (e) => {
        e.preventDefault();
        chatBox.classList.add('drag-over');
      });
      dropzone.addEventListener(evtName, (e) => {
        e.preventDefault();
        dropzone.classList.add('active');
      });
    });

    ['dragleave', 'drop'].forEach(evtName => {
      chatBox.addEventListener(evtName, (e) => {
        e.preventDefault();
        if (evtName === 'drop' || !chatBox.contains(e.relatedTarget)) {
          chatBox.classList.remove('drag-over');
        }
      });
      dropzone.addEventListener(evtName, (e) => {
        e.preventDefault();
        dropzone.classList.remove('active');
      });
    });

    chatBox.addEventListener('drop', (e) => {
      const files = e.dataTransfer?.files;
      if (files && files.length) {
        processUploadedFiles(files);
      }
    });

    function showTyping() {
      const typing = document.createElement('div');
      typing.id = 'rag-typing-ind';
      typing.className = 'rag-bubble-wrapper bot';
      typing.innerHTML = `
        <div class="rag-bubble">
          <div class="rag-typing-dots">
            <span class="rag-typing-dot"></span>
            <span class="rag-typing-dot"></span>
            <span class="rag-typing-dot"></span>
          </div>
        </div>
      `;
      messagesArea.appendChild(typing);
      messagesArea.scrollTop = messagesArea.scrollHeight;
    }

    function hideTyping() {
      const typing = document.getElementById('rag-typing-ind');
      if (typing) typing.remove();
    }

    async function handleSend() {
      const text = input.value.trim();
      if (!text) return;

      toggleKB(false);
      addMessage(text, true);
      input.value = '';
      sendBtn.disabled = true;

      showTyping();
      const requestKbVersion = kbVersion;

      try {
        const result = await answerWithRAG(text);
        hideTyping();
        if (requestKbVersion !== kbVersion) {
          // Knowledge base changed while this request was in-flight; skip stale reply
          addMessage('Your sources changed while generating that answer. Please ask again using your updated files.', false, { silentHistory: true });
          return;
        }
        addMessage(result.text, false, {
          citations: result.citations,
          showUploadBtn: result.showUploadBtn
        });
      } catch (err) {
        hideTyping();
        addMessage('Could not process your request right now. Please try again.', false);
      } finally {
        sendBtn.disabled = false;
        input.focus();
      }
    }

    sendBtn.addEventListener('click', handleSend);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleSend();
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initRagChatbot);
  } else {
    initRagChatbot();
  }
})();

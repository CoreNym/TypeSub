const stage = document.getElementById('stage');
const caption = document.getElementById('caption');
const measure = document.getElementById('measure');
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
let frame = { typed: '', syllables: [], cursor: false, visible: true, settings: {} };

// Layout rebuilds the glyph nodes, so keep entry times independently of the DOM.
const entrances = new Set(['fade', 'pop', 'slide', 'bounce', 'glitch']);
const starts = [];
let previousCue;
let previousText = '';
let previousMode;

function glyphsForFrame(settings) {
  const glyphs = [];
  const mode = settings.animation;
  const karaoke = mode === 'karaoke';
  const text = karaoke ? frame.karaokeText ?? frame.typed : frame.typed;
  const effect = entrances.has(mode);
  const now = document.timeline.currentTime;
  let stable = 0;
  if (effect && previousCue === frame.cueId) {
    while (stable < text.length && previousText[stable] === text[stable]) stable++;
  }
  if (previousMode !== mode) starts.length = 0;
  // Follow the current Han character or English word, skipping trailing punctuation.
  const active = karaoke && /[a-zA-Z0-9'’]+(?=[\s\p{P}]*$)|[^\s\p{P}](?=[\s\p{P}]*$)/u.exec(frame.typed);
  let focus = -1;
  let index = 0;
  for (const { segment, index: offset } of graphemes.segment(text)) {
    const glyph = document.createElement('span');
    glyph.className = 'glyph';
    if (effect) {
      const position = glyphs.length;
      if (offset >= stable) starts[position] = now;
      const age = now - (starts[position] ?? -Infinity);
      if (age < 450) {
        glyph.dataset.effect = mode;
        glyph.style.animationDelay = `${-age}ms`;
      }
    } else if (karaoke) {
      if (offset >= frame.typed.length) glyph.classList.add('upcoming');
      else {
        focus = glyphs.length;
        if (active && offset >= active.index && offset < active.index + active[0].length) {
          glyph.classList.add('singing');
        }
      }
    }
    if (settings.pinyin !== false) {
      const syllable = document.createElement('span');
      syllable.className = 'syllable';
      syllable.textContent = frame.syllables[index] || '';
      glyph.append(syllable);
    }
    const character = document.createElement('span');
    character.className = 'character';
    character.textContent = segment;
    glyph.append(character);
    glyphs.push(glyph);
    index += [...segment].length;
  }
  if (effect) starts.length = glyphs.length;
  previousCue = frame.cueId;
  previousText = text;
  previousMode = mode;
  return { glyphs, focus: karaoke ? Math.max(0, focus) : -1 };
}

function wrap(glyphs, boxes, vertical, lineLimit, pageLimit, cursor, cursorBox, focus = -1) {
  const lines = [];
  let items = [];
  let length = 0;
  let depth = 0;
  for (let index = 0; index < glyphs.length; index++) {
    const box = boxes[index];
    const advance = vertical ? box.height : box.width;
    if (items.length && length + advance > lineLimit) {
      lines.push({ items, depth, length });
      items = [];
      length = 0;
      depth = 0;
    }
    items.push(glyphs[index]);
    length += advance;
    depth = Math.max(depth, vertical ? box.width : box.height);
  }
  if (items.length) lines.push({ items, depth, length });

  // Slide by complete lines or columns as new text fills the source.
  // A karaoke preview can span pages. Keep the active line on screen.
  let end = focus < 0 ? lines.length : lines.findIndex(line => line.items.includes(glyphs[focus])) + 1;
  let start = end;
  let used = 0;
  while (start > 0 && used + lines[start - 1].depth <= pageLimit) {
    used += lines[--start].depth;
  }
  while (end < lines.length && used + lines[end].depth <= pageLimit) used += lines[end++].depth;
  const page = lines.slice(start, end);
  if (cursor) {
    const last = page.at(-1);
    if (last) {
      const advance = vertical ? cursorBox.height : cursorBox.width;
      const cursorDepth = vertical ? cursorBox.width : cursorBox.height;
      if (last.length + advance > lineLimit || cursorDepth > last.depth) cursor.classList.add('inset');
      last.items.push(cursor);
    } else if (!glyphs.length) {
      page.push({ items: [cursor] });
    }
  }
  return page;
}

function render() {
  const settings = frame.settings;
  stage.hidden = !frame.visible;
  stage.classList.toggle('faded', Boolean(frame.faded));
  stage.style.background = ({
    green: '#18d27b', black: '#060908', custom: settings.backgroundColor || '#18d27b'
  })[settings.backgroundMode] || 'transparent';
  if (!frame.visible) return;

  const { clientWidth: width, clientHeight: height } = stage;
  if (!width || !height) return;
  const vertical = settings.orientation === 'vertical';
  const size = Math.min(Math.max(1, Number(settings.fontSize) || 64), width, height);
  const padding = Math.min(6, width * .035, height * .035);
  const contentWidth = width - padding * 2;
  const contentHeight = height - padding * 2;
  const outline = Math.max(0, settings.outlineWidth ?? 3);
  const pinyinSize = Math.max(.35, Math.min(.75, (Number(settings.pinyinSize) || 55) / 100));
  stage.style.setProperty('--padding', `${padding}px`);
  stage.style.setProperty('--pinyin-size', `${pinyinSize}em`);
  stage.style.fontFamily = `${JSON.stringify(settings.fontFamily || 'Microsoft YaHei UI')}, sans-serif`;
  stage.style.color = settings.textColor || '#ffffff';
  const setFont = (value) => {
    stage.style.fontSize = `${value}px`;
    stage.style.setProperty('--stroke', `${Math.min(outline, padding, value * .08)}px ${settings.outlineColor || '#081019'}`);
  };
  setFont(size);
  stage.classList.toggle('vertical', vertical);
  const direction = ['left', 'right'].includes(settings.direction) ? settings.direction : 'center';
  const anchor = ['center', 'bottom'].includes(settings.verticalAnchor) ? settings.verticalAnchor : 'top';
  caption.className = `${direction} ${anchor}-anchor ${settings.centerMode === 'line' ? 'per-line' : 'block'}`;
  const { glyphs, focus } = glyphsForFrame(settings);
  const cursor = frame.cursor && settings.cursorBlink !== false ? document.createElement('span') : null;
  if (cursor) cursor.className = 'cursor';
  measure.replaceChildren(...(cursor ? [...glyphs, cursor] : glyphs));
  let boxes = glyphs.map((glyph) => glyph.getBoundingClientRect());
  const scaleBoxes = !boxes.length && cursor ? [cursor.getBoundingClientRect()] : boxes;
  const scale = scaleBoxes.reduce((ratio, box) => Math.min(ratio, contentWidth / (box.width || 1),
    contentHeight / (box.height || 1)), 1);
  if (scale < 1) {
    setFont(size * scale * .97);
    boxes = glyphs.map((glyph) => glyph.getBoundingClientRect());
  }

  const tracks = document.createElement('div');
  tracks.className = 'tracks';
  const lineLimit = vertical ? contentHeight : contentWidth;
  const pageLimit = vertical ? contentWidth : contentHeight;
  const cursorBox = cursor?.getBoundingClientRect();
  for (const line of wrap(glyphs, boxes, vertical, lineLimit, pageLimit, cursor, cursorBox, focus)) {
    const track = document.createElement('div');
    track.className = 'track';
    track.append(...line.items);
    tracks.append(track);
  }
  caption.replaceChildren(tracks);
  measure.replaceChildren();
}

let pendingRender = false;
function scheduleRender() {
  if (pendingRender) return;
  pendingRender = true;
  requestAnimationFrame(() => {
    pendingRender = false;
    render();
  });
}

const events = new EventSource('./events');
events.onmessage = (event) => {
  frame = JSON.parse(event.data);
  scheduleRender();
};
events.onerror = () => {
  frame = { ...frame, typed: '', syllables: [], cursor: false, visible: false };
  scheduleRender();
};
new ResizeObserver(render).observe(document.body);

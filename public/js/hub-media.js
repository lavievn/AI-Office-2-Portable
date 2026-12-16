// Native media and deterministic document rendering. Viewing never requests a model.
const element = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const observed = new Set();
const lazy = new IntersectionObserver(
  (entries) => {
    for (const { target, isIntersecting } of entries)
      if (isIntersecting) {
        const src = target.dataset.mediaSrc;
        if (src) {
          target.src = src;
          delete target.dataset.mediaSrc;
        }
        lazy.unobserve(target);
        observed.delete(target);
      }
  },
  { rootMargin: '250px' },
);
function defer(node, url) {
  node.dataset.mediaSrc = url;
  observed.add(node);
  lazy.observe(node);
}
export function pruneMedia() {
  for (const [details, job] of activePdfs)
    if (!details.isConnected) {
      job.destroy().catch(() => {});
      activePdfs.delete(details);
    }
  for (const node of observed)
    if (!node.isConnected) {
      lazy.unobserve(node);
      observed.delete(node);
      if (node.pause) {
        node.pause();
        node.removeAttribute('src');
        node.load();
      }
    }
}
function safeExternal(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}
export function markdown(text) {
  const box = element('div', 'safe-markdown');
  let code = null;
  for (const line of String(text).split('\n')) {
    if (line.startsWith('```')) {
      if (code) code = null;
      else {
        code = element('pre');
        box.append(code);
      }
      continue;
    }
    if (code) {
      code.textContent += line + '\n';
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      box.append(element(`h${Math.min(4, h[1].length + 1)}`, '', h[2]));
      continue;
    }
    if (/^[-*] /.test(line)) {
      box.append(element('p', 'markdown-item', '• ' + line.slice(2)));
      continue;
    }
    const p = element('p');
    let at = 0;
    for (const match of line.matchAll(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g)) {
      p.append(document.createTextNode(line.slice(at, match.index)));
      const url = safeExternal(match[2]);
      if (url) {
        const link = element('a', '', match[1]);
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        p.append(link);
      } else p.append(document.createTextNode(match[0]));
      at = match.index + match[0].length;
    }
    p.append(document.createTextNode(line.slice(at)));
    box.append(p);
  }
  return box;
}
function dialog(title) {
  const d = element('dialog', 'media-dialog'),
    header = element('header', 'media-dialog-head');
  header.append(element('strong', '', title));
  const close = element('button', '', 'Close ×');
  close.type = 'button';
  close.onclick = () => d.close();
  header.append(close);
  d.append(header);
  document.body.append(d);
  d.addEventListener(
    'close',
    () => {
      for (const media of d.querySelectorAll('video,audio')) media.pause();
      d.remove();
    },
    { once: true },
  );
  d.showModal();
  return d;
}
function zoomControls(targets) {
  const controls = element('div', 'media-zoom'),
    range = element('input');
  range.type = 'range';
  range.min = '0.25';
  range.max = '4';
  range.step = '0.05';
  range.value = '1';
  range.setAttribute('aria-label', 'Synchronized zoom');
  let x = 0,
    y = 0,
    drag = null;
  const apply = () =>
    targets.forEach((t) => (t.style.transform = `translate(${x}px,${y}px) scale(${range.value})`));
  range.oninput = apply;
  const reset = element('button', '', 'Reset view');
  reset.type = 'button';
  reset.onclick = () => {
    range.value = '1';
    x = y = 0;
    apply();
  };
  controls.append(element('span', '', 'Zoom'), range, reset);
  for (const target of targets) {
    target.onpointerdown = (event) => {
      if (event.button !== 0) return;
      drag = { x: event.clientX - x, y: event.clientY - y };
      target.setPointerCapture(event.pointerId);
      event.preventDefault();
    };
    target.onpointermove = (event) => {
      if (drag) {
        x = event.clientX - drag.x;
        y = event.clientY - drag.y;
        apply();
      }
    };
    target.onpointerup = () => (drag = null);
    target.onpointercancel = () => (drag = null);
    target.onwheel = (event) => {
      event.preventDefault();
      range.value = String(
        Math.max(0.25, Math.min(4, Number(range.value) + (event.deltaY < 0 ? 0.1 : -0.1))),
      );
      apply();
    };
  }
  return controls;
}
function imageViewer(a, feedback) {
  const d = dialog(
      `${a.name} · revision ${a.revision ?? 'unspecified'} · ${a.sha?.slice(0, 8) ?? 'SHA unspecified'}`,
    ),
    stage = element('div', 'image-stage'),
    img = element('img');
  img.src = a.contentUrl;
  img.alt = a.name;
  img.draggable = false;
  stage.append(img);
  d.append(zoomControls([img]), stage);
  if (feedback) {
    const hint = element(
      'p',
      'media-hint',
      'Double-click an evidence point to comment. Coordinates are stored relative to the displayed image.',
    );
    d.append(hint);
    img.ondblclick = (event) => {
      const r = img.getBoundingClientRect();
      feedback(a, {
        x: Math.max(0, Math.min(1, (event.clientX - r.left) / r.width)),
        y: Math.max(0, Math.min(1, (event.clientY - r.top) / r.height)),
      });
    };
  }
}
const activePdfs = new Map();
async function renderPdf(details, a) {
  const pdf = await import('/vendor/hub-pdf/pdf.mjs');
  pdf.GlobalWorkerOptions.workerSrc = '/vendor/hub-pdf/pdf.worker.mjs';
  if (!details.isConnected) return;
  const job = pdf.getDocument({
    url: a.contentUrl,
    isEvalSupported: false,
    enableXfa: false,
    useWasm: false,
    maxImageSize: 16000000,
    disableAutoFetch: true,
    disableStream: true,
  });
  activePdfs.set(details, job);
  try {
    const doc = await job.promise;
    const canvas = element('canvas', 'pdf-preview'),
      actions = element('div', 'pdf-controls'),
      prev = element('button', '', 'Previous'),
      next = element('button', '', 'Next'),
      counter = element('span');
    prev.type = next.type = 'button';
    let current = 1;
    async function paint(number) {
      prev.disabled = next.disabled = true;
      current = number;
      const page = await doc.getPage(current),
        base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(2, 1400 / Math.max(base.width, base.height)) });
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await page.render({ canvas, viewport, annotationMode: pdf.AnnotationMode.DISABLE }).promise;
      page.cleanup();
      counter.textContent = 'Page ' + current + ' of ' + doc.numPages;
      prev.disabled = current <= 1;
      next.disabled = current >= doc.numPages;
    }
    prev.onclick = () => paint(current - 1).catch(() => (counter.textContent = 'Page unavailable'));
    next.onclick = () => paint(current + 1).catch(() => (counter.textContent = 'Page unavailable'));
    actions.append(prev, counter, next);
    details.append(actions, canvas);
    await paint(1);
  } catch (err) {
    activePdfs.delete(details);
    await job.destroy();
    throw err;
  }
}
export function createMediaWorkspace({ loadText, feedback, markEvidence, onError }) {
  const selected = new Map(),
    bar = element('div', 'compare-bar hidden');
  const compare = element('button', '', 'Compare selected evidence');
  compare.type = 'button';
  compare.onclick = () => openComparison([...selected.values()]);
  const clear = element('button', '', 'Clear');
  clear.type = 'button';
  clear.onclick = () => {
    selected.clear();
    bar.classList.add('hidden');
    document.querySelectorAll('[data-compare-id]').forEach((n) => (n.checked = false));
  };
  bar.append(compare, clear);
  document.body.append(bar);
  function openComparison(items) {
    if (items.length !== 2) return;
    const [a, b] = items;
    if (a.projectId && b.projectId && a.projectId !== b.projectId) {
      onError('Compare evidence within the same project.');
      return;
    }
    const d = dialog('Visual review · recorded artifacts'),
      names = element('div', 'comparison-labels');
    for (const a of items)
      names.append(
        element('span', '', `${a.name} · rev ${a.revision ?? '?'} · ${a.sha?.slice(0, 8) ?? 'SHA ?'}`),
      );
    d.append(names);
    const viewport = element('div', 'comparison-viewport'),
      pair = element('div', 'comparison-pair'),
      left = element('div', 'comparison-image'),
      right = element('div', 'comparison-image comparison-overlay');
    for (const [a, container] of [
      [items[0], left],
      [items[1], right],
    ]) {
      const image = element('img');
      image.src = a.contentUrl;
      image.alt = a.name;
      image.draggable = false;
      container.append(image);
    }
    pair.append(left, right);
    viewport.append(pair);
    const tools = element('div', 'comparison-tools'),
      split = element('input');
    split.type = 'range';
    split.min = '0';
    split.max = '100';
    split.value = '50';
    split.setAttribute('aria-label', 'Before after divider');
    split.oninput = () => (right.style.clipPath = `inset(0 ${100 - Number(split.value)}% 0 0)`);
    split.oninput();
    const mode = element('select');
    for (const [v, label] of [
      ['overlay', 'Before / after slider'],
      ['side', 'Side by side'],
    ]) {
      const option = element('option', '', label);
      option.value = v;
      mode.append(option);
    }
    mode.onchange = () => {
      pair.classList.toggle('side-by-side', mode.value === 'side');
      split.disabled = mode.value === 'side';
      right.style.clipPath = mode.value === 'side' ? 'none' : `inset(0 ${100 - Number(split.value)}% 0 0)`;
    };
    tools.append(mode, split);
    d.append(tools, zoomControls([pair]), viewport);
    const actions = element('div', 'comparison-actions');
    for (const a of items) {
      const comment = element('button', '', `Comment: ${a.name}`);
      comment.type = 'button';
      comment.onclick = () => feedback?.(a, {});
      actions.append(comment);
      if (markEvidence) {
        const mark = element('button', '', `Mark current: ${a.name}`);
        mark.type = 'button';
        mark.onclick = async () => {
          try {
            await markEvidence(a);
            mark.textContent = 'Marked for this revision';
          } catch (error) {
            onError(error.message);
          }
        };
        actions.append(mark);
      }
    }
    d.append(actions);
  }
  function card(a) {
    const box = element('section', 'artifact-card'),
      heading = element('div', 'artifact-heading');
    heading.append(
      element('strong', '', a.name),
      element(
        'span',
        '',
        `${a.mime} · ${a.size ? `${(a.size / 1048576).toFixed(2)} MB` : 'size unspecified'}`,
      ),
    );
    box.append(heading);
    if (a.externalUrl) {
      const link = safeExternal(a.externalUrl);
      if (link) {
        const aLink = element('a', 'external-build', `Open ${new URL(link).hostname} build ↗`);
        aLink.href = link;
        aLink.target = '_blank';
        aLink.rel = 'noopener noreferrer';
        box.append(aLink);
      }
      if (a.build) {
        box.append(
          element(
            'p',
            '',
            [
              a.build.version,
              a.build.testStatus || 'Test status unspecified',
              a.build.timestamp ? new Date(a.build.timestamp).toLocaleString() : 'Build time unspecified',
              a.uploader,
            ]
              .filter(Boolean)
              .join(' · '),
          ),
          element('p', '', a.build.releaseNotes || ''),
          element('code', '', a.checksum || 'No checksum supplied'),
        );
      }
    } else if (a.mime.startsWith('image/')) {
      const image = element('img', 'artifact-image');
      image.alt = a.name;
      image.loading = 'lazy';
      image.decoding = 'async';
      defer(image, a.contentUrl);
      image.onclick = () => imageViewer(a, feedback);
      box.append(image);
      if (a.mime === 'image/gif') {
        const freeze = element('button', '', 'Pause GIF');
        freeze.type = 'button';
        let canvas = null;
        freeze.onclick = () => {
          if (canvas) {
            canvas.remove();
            canvas = null;
            image.classList.remove('hidden');
            image.src = a.contentUrl;
            freeze.textContent = 'Pause GIF';
          } else if (image.complete && image.naturalWidth) {
            canvas = element('canvas', 'artifact-image');
            canvas.width = image.naturalWidth;
            canvas.height = image.naturalHeight;
            canvas.getContext('2d').drawImage(image, 0, 0);
            image.after(canvas);
            image.classList.add('hidden');
            freeze.textContent = 'Replay GIF';
          }
        };
        box.append(freeze);
      }
      const choose = element('label', 'compare-select'),
        check = element('input');
      check.type = 'checkbox';
      check.dataset.compareId = a.id;
      check.checked = selected.has(a.id);
      check.onchange = () => {
        if (check.checked) {
          if (selected.size >= 2) {
            check.checked = false;
            onError('Select two images at a time.');
            return;
          }
          selected.set(a.id, a);
        } else selected.delete(a.id);
        bar.classList.toggle('hidden', selected.size !== 2);
      };
      choose.append(check, document.createTextNode('Compare image'));
      box.append(choose);
    } else if (a.mime.startsWith('video/') || a.mime.startsWith('audio/')) {
      const video = a.mime.startsWith('video/'),
        media = element(video ? 'video' : 'audio', 'artifact-player');
      media.controls = true;
      media.preload = 'none';
      media.autoplay = false;
      if (video) {
        media.playsInline = true;
        media.preload = 'metadata';
        media.addEventListener(
          'loadeddata',
          () => {
            if (!media.videoWidth || media.currentTime > 0.05) return;
            const c = element('canvas');
            c.width = Math.min(640, media.videoWidth);
            c.height = Math.min(
              640,
              Math.max(1, Math.round((c.width * media.videoHeight) / media.videoWidth)),
            );
            c.getContext('2d').drawImage(media, 0, 0, c.width, c.height);
            media.poster = c.toDataURL('image/jpeg', 0.8);
          },
          { once: true },
        );
      }
      defer(media, a.contentUrl + (video ? '#t=0.001' : ''));
      box.append(media);
      if (video) {
        const options = element('div', 'player-options'),
          speed = element('select');
        speed.setAttribute('aria-label', 'Playback speed');
        for (const value of [0.5, 0.75, 1, 1.25, 1.5, 2]) {
          const o = element('option', '', `${value}×`);
          o.value = String(value);
          o.selected = value === 1;
          speed.append(o);
        }
        speed.onchange = () => (media.playbackRate = Number(speed.value));
        const loop = element('label'),
          check = element('input');
        check.type = 'checkbox';
        check.onchange = () => (media.loop = check.checked);
        loop.append(check, document.createTextNode('Loop'));
        const at = element('button', '', 'Comment at current time');
        at.type = 'button';
        at.onclick = () => feedback?.(a, { seconds: media.currentTime });
        options.append(speed, loop, at);
        box.append(options);
      }
    } else {
      const details = element('details', 'artifact-document'),
        summary = element(
          'summary',
          '',
          a.mime === 'application/pdf' ? 'Preview PDF' : 'Preview document / log',
        );
      details.append(summary);
      let loaded = false;
      details.ontoggle = async () => {
        if (!details.open || loaded) return;
        loaded = true;
        if (a.mime === 'application/pdf') {
          try {
            await renderPdf(details, a);
          } catch {
            details.append(element('p', '', 'PDF preview unavailable. Download the original to inspect it.'));
          }
        } else
          try {
            const preview = await loadText(a.id);
            details.append(
              a.mime === 'text/markdown'
                ? markdown(preview.text)
                : element('pre', 'text-preview', preview.text),
            );
            if (preview.truncated)
              details.append(
                element(
                  'p',
                  'media-hint',
                  'Preview is truncated. Download the original for the full document.',
                ),
              );
          } catch (error) {
            details.append(element('p', '', error.message));
          }
      };
      box.append(details);
    }
    const footer = element('div', 'artifact-footer');
    footer.append(
      element(
        'span',
        '',
        `Revision ${a.revision ?? '?'} · ${a.sha?.slice(0, 8) ?? 'SHA ?'} · SHA-256 ${a.checksum?.slice(0, 12) ?? 'not supplied'}`,
      ),
    );
    if (a.contentUrl) {
      const download = element('a', '', 'Download original ↧');
      download.href = a.contentUrl + '?download=1';
      download.rel = 'noopener';
      footer.append(download);
    }
    if (feedback) {
      const button = element('button', '', 'Review / comment');
      button.type = 'button';
      button.onclick = () => feedback(a, {});
      footer.append(button);
    }
    box.append(footer);
    return box;
  }
  return { card, openComparison };
}

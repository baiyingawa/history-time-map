'use strict';

const dataRoot = new URL(document.currentScript.dataset.root, document.baseURI);
const imageLicenses = {
  'CC0 1.0': 'https://creativecommons.org/publicdomain/zero/1.0/',
  'CC BY 4.0': 'https://creativecommons.org/licenses/by/4.0/',
  'CC BY-SA 3.0': 'https://creativecommons.org/licenses/by-sa/3.0/',
  'CC BY-SA 4.0': 'https://creativecommons.org/licenses/by-sa/4.0/',
};

async function readJSON(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`无法读取 ${url.pathname}（HTTP ${response.status}）`);
  return response.json();
}

async function loadTopic() {
  const { activeTopic } = await readJSON(new URL('catalog.json', dataRoot));
  if (typeof activeTopic !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(activeTopic)) {
    throw new Error('目录中的专题编号无效');
  }
  const topicRoot = new URL(`${activeTopic}/`, dataRoot);
  const [topic, geography, evidence, articles, illustrations, map] = await Promise.all(
    ['topic.json', 'geography.json', 'evidence.json', 'articles.json', 'illustrations.json', 'map/map-data.json']
      .map(file => readJSON(new URL(file, topicRoot))),
  );
  const byEvent = new Map(articles.events.map(article => [article.id, article]));
  const events = evidence.events.map(event => ({
    ...event,
    article: byEvent.get(event.id),
    illustrations: (illustrations[event.id] || []).map(asset => ({
      ...asset,
      src: new URL(asset.file, topicRoot).href,
      licenseUrl: asset.licenseUrl || imageLicenses[asset.license],
    })),
  }));
  return { topic, geography, events, map, model: articles.model, licenseUrl: new URL('map/LICENSE', topicRoot) };
}

function mountAtlas({ topic, geography, events, map, model, licenseUrl }) {
  const byId = id => document.getElementById(id);
  const make = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const { minYear: minimum, maxYear: maximum, milestones: keyEvents } = topic;
  const { territories: territory, cities, waters, longitudeScale: lonScale } = geography;
  const mapColors = {
    surround: '#e5ebe8', land: '#f3f0e7', water: '#dfedf2', coast: '#8fa8ae',
    riverHalo: '#f8fcfd90', river: '#5688a5a8', grid: '#465f6f29', frame: '#6b7f8378',
    ink: '#344548', muted: '#526568', halo: '#faf9f2', waterInk: '#3d6677',
    changeEdge: '#324b5b', light: '#fcfcf8', effect: '#245864',
  };
  const canvas = byId('map-canvas');
  const effectsCanvas = byId('effects-canvas');
  const field = byId('map-field');
  const ctx = canvas.getContext('2d');
  const effectsCtx = effectsCanvas.getContext('2d');
  const query = byId('query');
  const results = byId('results');
  const slider = byId('year-slider');
  const settingsDialog = byId('settings-dialog');
  const strongSnapToggle = byId('strong-event-snap');
  const strongSnapPreference = 'history-map:strong-event-snap';
  const skipEmptyToggle = byId('skip-empty-years');
  const skipEmptyPreference = 'history-map:skip-empty-years';
  const timelineTrack = byId('timeline-track');
  const timelineLine = byId('timeline-line-path');
  const timelineTickPath = byId('timeline-tick-path');
  const timelineMajorPath = byId('timeline-major-path');
  const timelineCurrent = byId('timeline-current');
  const timelineFocusYear = byId('timeline-focus-year');
  const changeButton = byId('show-change');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

  const [minLon, minLat, maxLon, maxLat] = map.bounds;
  const centerLon = (minLon + maxLon) / 2;
  const centerLat = (minLat + maxLat) / 2;
  const gridStep = 5;
  const firstGridLon = Math.ceil(minLon / gridStep) * gridStep;
  const firstGridLat = Math.ceil(minLat / gridStep) * gridStep;
  const view = { width: 0, height: 0, ratio: 1, zoom: 1, x: 0, y: 0, base: 1 };
  let year = topic.defaultYear;
  let selected = null;
  let placeFocus = null;
  let reading = false;
  let displayStage = null;
  let yearEvents = [];
  let pins = [];
  let drawPending = false;
  let animation = null;
  let animationFrame = 0;
  let options = [];
  let activeOption = -1;
  const axisPadding = 8;
  const snapRadius = 1.25;
  const recordedYears = new Set(events.map(event => event.year));
  const recordedYearOrder = [...recordedYears].sort((a, b) => a - b);
  const axisTickLabels = new Set(topic.ticks);
  const importantYears = new Set([...axisTickLabels, ...events.filter(event => keyEvents.includes(event.id)).map(event => event.year)]);
  const axisLabels = new Map();
  let timelinePointer = null;

  function stageFor(value) {
    const sourceYear = topic.snapshotOverrides[value] ?? value;
    return map.stages.find(stage => sourceYear >= stage.from && sourceYear <= stage.to);
  }

  function periodFor(value) {
    return topic.periods.findLast(period => period.from <= value)?.name ?? '';
  }

  function polityName(region, value) {
    const { names, name } = territory[region.polity];
    return names?.find(entry => value <= entry.through)?.name ?? name ?? region.name.split('（')[0];
  }

  function isCapital(city) {
    const rule = city.capital;
    if (!rule || rule.excludeEvents?.includes(selected?.id)) return false;
    return rule.includeEvents?.includes(selected?.id)
      || rule.ranges.some(([from, to]) => from <= year && year <= to);
  }

  function screen([lon, lat]) {
    const scale = view.base * view.zoom;
    return [view.width / 2 + view.x + (lon - centerLon) * scale * lonScale,
      (view.height - 27) / 2 + view.y - (lat - centerLat) * scale];
  }

  function geographic(x, y) {
    const scale = view.base * view.zoom;
    return [centerLon + (x - view.width / 2 - view.x) / (scale * lonScale),
      centerLat - (y - (view.height - 27) / 2 - view.y) / scale];
  }

  function pathFrom(rings, close = false) {
    const path = new Path2D();
    for (const ring of rings) {
      path.moveTo(ring[0], ring[1]);
      for (let i = 2; i < ring.length; i += 2) path.lineTo(ring[i], ring[i + 1]);
      if (close) path.closePath();
    }
    return path;
  }

  const land = pathFrom(map.land, true);
  const coasts = pathFrom(map.coastlines);
  const rivers = pathFrom(map.rivers);
  const regions = new WeakMap();
  const transfers = new WeakMap();
  for (const stage of map.stages) {
    for (const region of stage.regions) regions.set(region, pathFrom(region.rings, true));
    for (const transfer of stage.changes || []) transfers.set(transfer, pathFrom(transfer.rings, true));
  }

  function mapText(text, x, y, { font = '500 11px "Noto Sans SC", "Microsoft YaHei", sans-serif', fill = mapColors.ink, halo = mapColors.halo, align = 'center', angle = 0 } = {}) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.font = font;
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 2.6;
    ctx.lineJoin = 'round';
    if (halo) {
      ctx.strokeStyle = halo;
      ctx.strokeText(text, 0, 0);
    }
    ctx.fillStyle = fill;
    ctx.fillText(text, 0, 0);
    ctx.restore();
  }

  function blend(from, to, amount) {
    const rgb = hex => hex.slice(1).match(/../g).map(value => parseInt(value, 16));
    const start = rgb(from);
    const channels = rgb(to).map((end, i) => Math.round(start[i] + (end - start[i]) * amount));
    return '#' + channels.map(value => value.toString(16).padStart(2, '0')).join('');
  }

  function transferColor(change, progress) {
    const base = territory[change.toPolity].fill;
    const target = blend(base, mapColors.light, 0.2);
    return blend(territory[change.fromPolity].fill, target, progress);
  }

  function mapTransform() {
    const s = view.base * view.zoom;
    const [x, y] = screen([0, 0]);
    ctx.transform(s * lonScale, 0, 0, -s, x, y);
    return s;
  }

  function drawGraticule(sheet) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(sheet.left, sheet.top, sheet.width, sheet.height);
    ctx.clip();
    ctx.strokeStyle = mapColors.grid;
    ctx.setLineDash([2, 5]);
    ctx.lineWidth = 0.7;
    for (let lon = firstGridLon; lon < maxLon; lon += gridStep) {
      const [x] = screen([lon, 0]);
      ctx.beginPath();
      ctx.moveTo(x, sheet.top);
      ctx.lineTo(x, sheet.bottom);
      ctx.stroke();
    }
    for (let lat = firstGridLat; lat < maxLat; lat += gridStep) {
      const [, y] = screen([0, lat]);
      ctx.beginPath();
      ctx.moveTo(sheet.left, y);
      ctx.lineTo(sheet.right, y);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawSheet() {
    const [left, top] = screen([minLon, maxLat]);
    const [right, bottom] = screen([maxLon, minLat]);
    const sheet = { left, top, right, bottom, width: right - left, height: bottom - top };
    ctx.fillStyle = mapColors.surround;
    ctx.fillRect(0, 0, view.width, view.height);
    ctx.fillStyle = mapColors.water;
    ctx.fillRect(left, top, sheet.width, sheet.height);
    ctx.save();
    const s = mapTransform();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.fillStyle = mapColors.land;
    ctx.fill(land, 'evenodd');
    for (const region of displayStage.regions) {
      const colors = territory[region.polity];
      ctx.fillStyle = colors.fill;
      ctx.strokeStyle = colors.edge;
      ctx.lineWidth = 0.85 / s;
      const shape = regions.get(region);
      ctx.fill(shape, 'evenodd');
      ctx.stroke(shape);
    }
    ctx.strokeStyle = mapColors.coast;
    ctx.lineWidth = 0.8 / s;
    ctx.stroke(coasts);
    ctx.strokeStyle = mapColors.riverHalo;
    ctx.lineWidth = 1.8 / s;
    ctx.stroke(rivers);
    ctx.strokeStyle = mapColors.river;
    ctx.lineWidth = 0.85 / s;
    ctx.stroke(rivers);
    if (animation?.plan.changes.length) {
      const { plan, fill } = animation;
      for (const transfer of plan.changes) {
        const shape = transfers.get(transfer);
        ctx.fillStyle = transferColor(transfer, fill);
        ctx.fill(shape, 'evenodd');
        ctx.strokeStyle = mapColors.changeEdge;
        ctx.lineWidth = 1.6 / s;
        ctx.setLineDash([5 / s, 4 / s]);
        ctx.stroke(shape);
      }
    }
    ctx.restore();
    drawGraticule(sheet);
    ctx.strokeStyle = mapColors.frame;
    ctx.lineWidth = 1;
    ctx.strokeRect(left + 0.5, top + 0.5, sheet.width - 1, sheet.height - 1);
    const numberStyle = { font: '10px Georgia, serif', fill: mapColors.muted, halo: '', align: 'center' };
    for (let lon = firstGridLon; lon < maxLon; lon += gridStep) {
      const [x] = screen([lon, 0]);
      if (top > 10) mapText(`${Math.abs(lon)}°${lon < 0 ? 'W' : lon > 0 ? 'E' : ''}`, x, top - 7, numberStyle);
    }
    for (let lat = firstGridLat; lat < maxLat; lat += gridStep) {
      const [, y] = screen([0, lat]);
      if (right < view.width - 28) mapText(`${Math.abs(lat)}°${lat < 0 ? 'S' : lat > 0 ? 'N' : ''}`, right + 15, y, numberStyle);
    }
    drawLabels();
    drawMapScale();
  }

  function drawLabels() {
    const narrow = view.width < 640;
    const mapFont = '"Atlas Serif", "Noto Serif SC", "Songti SC", SimSun, serif';
    for (const region of displayStage.regions) {
      const color = territory[region.polity];
      const label = color.labels?.find(entry => year <= entry.through)?.xy ?? color.label;
      const name = polityName(region, year);
      const main = color.major;
      if (!main && narrow && view.zoom < 1.4) continue;
      const [x, y] = screen(label);
      const size = main ? (narrow ? 19 : 30) : 13;
      mapText(name, x, y, { fill: color.ink, halo: '#faf9f2b3', font: `700 ${size}px ${mapFont}` });
    }
    for (const { name, xy, angle, kind } of waters) {
      if (narrow && kind === 'river') continue;
      const [x, y] = screen(xy);
      mapText(name, x, y, { fill: mapColors.waterInk, halo: '#eff8fa80', font: `500 ${kind === 'sea' ? 13 : 11}px ${mapFont}`, angle });
    }
    for (const city of cities) {
      const capital = isCapital(city);
      if (year < city.from || year > city.to || (city.detail && view.zoom < 1.36) || (narrow && !capital && view.zoom < 1.25)) continue;
      if (pins.some(pin => Math.hypot(pin.xy[0] - city.xy[0], pin.xy[1] - city.xy[1]) < (capital ? 0.14 : 0.34))) continue;
      const [x, y] = screen(city.xy);
      ctx.save();
      ctx.translate(x, y);
      if (capital) {
        ctx.rotate(Math.PI / 4);
        ctx.fillStyle = mapColors.light;
        ctx.fillRect(-3.4, -3.4, 6.8, 6.8);
        ctx.strokeStyle = mapColors.ink;
        ctx.lineWidth = 1;
        ctx.strokeRect(-3.4, -3.4, 6.8, 6.8);
      } else {
        ctx.beginPath();
        ctx.arc(0, 0, 2, 0, Math.PI * 2);
        ctx.fillStyle = mapColors.ink;
        ctx.fill();
      }
      ctx.restore();
      mapText(city.name, x + city.dx, y + city.dy, { align: city.dx < 0 ? 'right' : 'left', font: `${capital ? 700 : 500} ${capital ? 12 : 11}px ${mapFont}` });
    }
  }

  function drawMapScale() {
    if (view.width < 450) return;
    const pixelsPerKm = view.base * view.zoom * lonScale / (111.3 * Math.cos(centerLat * Math.PI / 180));
    const value = [500, 200, 100, 50].find(km => km * pixelsPerKm < 102) || 50;
    const width = pixelsPerKm * value;
    const x = view.width - width - 23;
    const y = view.height - 48;
    ctx.strokeStyle = mapColors.ink;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, y - 4);
    ctx.lineTo(x, y);
    ctx.lineTo(x + width, y);
    ctx.lineTo(x + width, y - 4);
    ctx.stroke();
    mapText(`约 ${value} 公里`, x + width / 2, y - 11, { font: '10px "Noto Sans SC", sans-serif' });
  }

  function drawEffects() {
    effectsCtx.clearRect(0, 0, view.width, view.height);
    if (!animation || animation.phase !== 'playing') return;
    const { plan, progress } = animation;
    const point = plan.event.location.coordinates;
    const coordinates = [...new Map((plan.event.mapPlaces || []).map(place => [place.name, place.coordinates])).values()];
    window.AtlasEffects.draw(effectsCtx, plan.preset, progress, {
      anchor: screen(point), points: coordinates.map(screen), width: view.width, height: view.height,
      color: mapColors.effect, seed: year,
    });
  }

  function draw() {
    drawPending = false;
    if (!view.width || !view.height || !displayStage) return;
    drawSheet();
    drawEffects();
    for (const pin of pins) {
      const [x, y] = screen(pin.xy);
      pin.node.style.left = `${x}px`;
      pin.node.style.top = `${y}px`;
      pin.node.classList.toggle('flip', x > view.width * 0.76);
      pin.node.hidden = x < 3 || y < 3 || x > view.width - 3 || y > view.height - 32;
    }
  }

  function scheduleDraw() {
    if (drawPending) return;
    drawPending = true;
    requestAnimationFrame(draw);
  }

  function sizeMap() {
    view.width = field.clientWidth;
    view.height = field.clientHeight;
    view.ratio = Math.min(devicePixelRatio || 1, 2);
    const margin = view.width < 500 ? 20 : 44;
    view.base = Math.max(1, Math.min((view.width - margin) / ((maxLon - minLon) * lonScale), (view.height - 62) / (maxLat - minLat)));
    for (const layer of [canvas, effectsCanvas]) {
      layer.width = Math.round(view.width * view.ratio);
      layer.height = Math.round(view.height * view.ratio);
    }
    ctx.setTransform(view.ratio, 0, 0, view.ratio, 0, 0);
    effectsCtx.setTransform(view.ratio, 0, 0, view.ratio, 0, 0);
    scheduleDraw();
  }

  function sourceLink(name, url) {
    const link = make('a', name);
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }

  function updateSources() {
    const { territories, basemap } = map.credits;
    const panel = byId('source-content');
    const credits = make('ul');
    const geodata = make('li');
    geodata.append(sourceLink(territories.name, `${territories.url}/tree/${territories.revision}`), ` · ${territories.license} · `,
      sourceLink('当前疆域数据', displayStage.source));
    const natural = make('li');
    natural.append(sourceLink(basemap.name, basemap.url), ` · ${basemap.license === 'Public domain' ? '公共领域' : basemap.license}`);
    const license = make('li');
    const lic = make('a', '疆域数据许可证');
    lic.href = licenseUrl.href;
    lic.download = `${territories.license}.txt`;
    license.append(lic);
    credits.append(geodata, natural, license);
    panel.replaceChildren(
      make('h3', '疆域与底图'), credits,
      make('h3', '快照使用方式'),
      make('p', topic.notes.snapshots),
      make('p', topic.notes.geography),
      make('h3', '事件讲解'),
      make('p', `事件正文由 ${model} 依据检索史料生成。每篇讲解附史料链接。`),
    );
  }

  function updateReader() {
    const reader = byId('reader');
    reader.hidden = !reading || !selected;
    if (reader.hidden) return;
    const event = selected;
    byId('reader-title').textContent = event.title;
    byId('reader-place').textContent = `${event.year} 年 · ${event.location.name}`;
    const body = byId('reader-body');
    body.replaceChildren();
    const article = event.article;
    if (article) {
      for (const paragraph of article.paragraphs) body.append(make('p', paragraph));
      body.append(make('p', article.mapNote, 'reader-note'));
    }
    if (event.mapPlaces?.length > 1) {
      body.append(make('h3', '关联地点'));
      const list = make('ul');
      for (const place of event.mapPlaces) list.append(make('li', `${place.name} · ${place.precision}`));
      body.append(list);
    }
    if (event.illustrations?.length) {
      body.append(make('h3', '相关图片'));
      for (const asset of event.illustrations) {
        const figure = make('figure', undefined, 'reader-illustration');
        const image = make('img');
        image.src = asset.src;
        image.alt = '';
        image.decoding = 'async';
        const caption = make('figcaption');
        caption.append(make('strong', `${asset.title} · ${asset.kind}`));
        const credit = make('span', `${asset.credit} · `);
        credit.append(asset.licenseUrl ? sourceLink(asset.license, asset.licenseUrl) : asset.license);
        if (asset.edits) credit.append(` · ${asset.edits}`);
        caption.append(credit, sourceLink('图片出处', asset.url));
        figure.append(image, caption);
        body.append(figure);
      }
    }
    body.append(make('h3', '史料出处'));
    const list = make('ul');
    const indexes = article?.sourceIndexes || event.sources.map((_, i) => i);
    for (const index of new Set(indexes)) {
      const [name, url] = event.sources[index];
      const item = make('li');
      item.append(sourceLink(name, url));
      list.append(item);
    }
    body.append(list);
    body.scrollTop = 0;
  }

  function buildPins() {
    const layer = byId('map-pins');
    pins = [];
    layer.replaceChildren();
    const add = (name, xy, event, label, active) => {
      const pin = make('button', undefined, 'map-pin');
      pin.type = 'button';
      pin.setAttribute('aria-label', event ? `${name}，${event.title}` : name);
      pin.title = event ? `${name} · ${event.title}` : name;
      pin.classList.toggle('active', active);
      const capital = cities.some(city => isCapital(city) && Math.hypot(city.xy[0] - xy[0], city.xy[1] - xy[1]) < 0.14);
      if (label) pin.append(make('b', capital ? `${name} · 都城` : name));
      pin.addEventListener('click', () => event && selectEvent(event));
      if (!event) pin.tabIndex = -1;
      layer.append(pin);
      pins.push({ xy, node: pin });
    };
    const seen = new Set();
    for (const event of yearEvents) {
      const xy = event.location.coordinates;
      const identity = xy.join(',');
      if (seen.has(identity)) continue;
      seen.add(identity);
      const active = selected?.id === event.id;
      const name = event.location.name.replace(/（今[^）]*）/, '').replace(/遗址一带$/, '').replace(/故城一带$/, '');
      add(name, xy, event, active || (!selected && !placeFocus), active);
    }
    if (selected) {
      for (const place of selected.mapPlaces || []) {
        const xy = place.coordinates;
        if (pins.some(pin => Math.hypot(xy[0] - pin.xy[0], xy[1] - pin.xy[1]) < 0.25)) continue;
        add(place.name, xy, selected, view.width > 570, false);
      }
    }
    if (placeFocus && !pins.some(pin => Math.hypot(placeFocus.xy[0] - pin.xy[0], placeFocus.xy[1] - pin.xy[1]) < 0.2)) {
      add(placeFocus.name, placeFocus.xy, null, true, true);
    }
  }

  function buildYearEvents() {
    const list = byId('events');
    list.replaceChildren();
    byId('event-count').textContent = `${yearEvents.length} 条`;
    if (!yearEvents.length) {
      list.append(make('p', '本年暂无收录事件，可沿时间轴查阅相邻年份。', 'no-events'));
      return;
    }
    for (const event of yearEvents) {
      const button = make('button', undefined, 'event');
      button.type = 'button';
      button.dataset.eventId = event.id;
      button.setAttribute('aria-pressed', String(selected?.id === event.id));
      const detail = make('span');
      detail.append(make('span', `${event.category} · ${event.location.name}`, 'event-meta'));
      detail.append(make('strong', event.title, 'event-title'));
      if (event.article) detail.append(make('span', event.article.summary, 'event-summary'));
      const arrow = make('span', '›', 'event-arrow');
      arrow.setAttribute('aria-hidden', 'true');
      button.append(detail, arrow);
      const asset = event.illustrations?.[0];
      if (asset) {
        const preview = make('span', undefined, 'event-illustration');
        const image = make('img');
        image.src = asset.src;
        image.alt = '';
        image.decoding = 'async';
        preview.append(image, make('span', `${asset.title} · ${asset.kind}`, 'event-caption'));
        button.append(preview);
      }
      button.addEventListener('click', () => selectEvent(event, button));
      list.append(button);
    }
  }

  function buildMilestones() {
    const root = byId('milestones');
    for (const id of keyEvents) {
      const event = events.find(item => item.id === id);
      if (!event) continue;
      const button = make('button', undefined, 'milestone');
      button.type = 'button';
      button.dataset.year = event.year;
      button.append(make('span', event.year), make('span', event.title));
      button.addEventListener('click', () => selectEvent(event));
      root.append(button);
    }
  }

  function timeProgress(value) { return (value - minimum) / (maximum - minimum); }

  function nearestRecordedYear(value) {
    return recordedYearOrder.reduce((closest, candidate) => (
      Math.abs(candidate - value) < Math.abs(closest - value) ? candidate : closest
    ), recordedYearOrder[0]);
  }

  function adjacentYear(direction) {
    if (!skipEmptyToggle.checked) return Math.max(minimum, Math.min(maximum, year + direction));
    return recordedYearOrder[recordedYearOrder.indexOf(year) + direction] ?? year;
  }

  function buildTicks() {
    const labels = byId('timeline-labels');
    for (const value of axisTickLabels) {
      const label = make('span', value);
      axisLabels.set(value, label);
      labels.append(label);
    }
  }

  function drawTimeline() {
    const length = Math.max(0, timelineTrack.clientHeight - axisPadding * 2);
    const x = parseFloat(getComputedStyle(timelineTrack).getPropertyValue('--axis-center')) - timelineTrack.clientLeft;
    const ticks = [];
    const majors = [];

    for (let value = minimum; value <= maximum; value++) {
      if (skipEmptyToggle.checked && !recordedYears.has(value)) continue;
      const y = axisPadding + timeProgress(value) * length;
      const major = importantYears.has(value);
      const tickEnd = x + (major ? 11 : 5);
      (major ? majors : ticks).push(`M${x} ${y.toFixed(2)}H${tickEnd}`);

      const label = axisLabels.get(value);
      if (label) {
        label.style.left = `${tickEnd + 7}px`;
        label.style.top = `${y}px`;
      }
    }

    timelineLine.setAttribute('d', `M${x} ${axisPadding}V${axisPadding + length}`);
    timelineTickPath.setAttribute('d', ticks.join(''));
    timelineMajorPath.setAttribute('d', majors.join(''));
    updateTimelineLabels(length);
  }

  function updateTimelineLabels(length = Math.max(0, timelineTrack.clientHeight - axisPadding * 2)) {
    for (const [value, label] of axisLabels) {
      label.hidden = (skipEmptyToggle.checked && !recordedYears.has(value))
        || (timelinePointer === null && Math.abs(timeProgress(value) - timeProgress(year)) * length < 13);
    }
  }

  function updateSliderLabel() {
    const fullSnap = strongSnapToggle.checked || skipEmptyToggle.checked;
    slider.setAttribute('aria-label', fullSnap ? '按住拖动查看有事件的年份' : '按住拖动查看年份');
  }

  function updateTimeline() {
    slider.value = year;
    updateSliderLabel();
    slider.setAttribute('aria-valuetext', `公元 ${year} 年`);
    timelineCurrent.value = String(year);
    timelineFocusYear.textContent = year;
    timelineTrack.style.setProperty('--progress', timeProgress(year));
    updateTimelineLabels();
  }

  function scrubTimeline(event) {
    const bounds = timelineTrack.getBoundingClientRect();
    const y = event.clientY - bounds.top - timelineTrack.clientTop - axisPadding;
    const length = Math.max(1, timelineTrack.clientHeight - axisPadding * 2);
    const position = Math.min(maximum, Math.max(minimum, minimum + y / length * (maximum - minimum)));
    const nearest = Math.round(position);
    let next = nearest;
    if (strongSnapToggle.checked || skipEmptyToggle.checked) {
      next = nearestRecordedYear(position);
    } else if (!recordedYears.has(nearest)) {
      const nearby = [];
      for (let value = Math.ceil(position - snapRadius); value <= position + snapRadius; value++) {
        if (recordedYears.has(value)) nearby.push(value);
      }
      if (nearby.length === 1 && importantYears.has(nearby[0])) next = nearby[0];
    }
    timelineTrack.classList.toggle('is-snapped', next !== nearest);
    if (next !== year) goToYear(next);
  }

  timelineTrack.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0 || timelinePointer !== null) return;
    event.preventDefault();
    timelinePointer = { id: event.pointerId, startYear: year };
    timelineTrack.setPointerCapture(event.pointerId);
    slider.focus({ preventScroll: true });
    timelineTrack.classList.add('is-scrubbing');
    scrubTimeline(event);
    updateTimelineLabels();
  });

  timelineTrack.addEventListener('pointermove', event => {
    if (timelinePointer?.id === event.pointerId) scrubTimeline(event);
  });

  function endTimelineScrub(event) {
    if (timelinePointer?.id !== event.pointerId) return;
    const { startYear } = timelinePointer;
    const committed = event.type === 'pointerup';
    if (committed) scrubTimeline(event);
    timelinePointer = null;
    timelineTrack.classList.remove('is-scrubbing', 'is-snapped');
    updateTimelineLabels();
    if (committed && year !== startYear) startChangePlayback(1);
  }

  timelineTrack.addEventListener('pointerup', endTimelineScrub);
  timelineTrack.addEventListener('pointercancel', endTimelineScrub);
  timelineTrack.addEventListener('lostpointercapture', endTimelineScrub);
  timelineTrack.addEventListener('contextmenu', event => event.preventDefault());
  new ResizeObserver(drawTimeline).observe(timelineTrack);

  const formatYears = (a, b) => a === b ? `${a} 年` : `${a}–${b} 年`;

  function updateLegend() {
    const label = formatYears(displayStage.from, displayStage.to);
    byId('snapshot-years').textContent = label;
    canvas.setAttribute('aria-label', `${year} 年，${periodFor(year)}。疆域快照 ${label}`);
    const legend = byId('legend');
    legend.replaceChildren();
    for (const region of displayStage.regions) {
      const item = make('li');
      item.append(swatch(territory[region.polity].fill, territory[region.polity].edge), polityName(region, year));
      legend.append(item);
    }
  }

  function swatch(fill, edge) {
    const node = make('i', undefined, 'swatch');
    node.style.setProperty('--swatch-color', fill);
    node.style.setProperty('--swatch-border', edge);
    node.setAttribute('aria-hidden', 'true');
    return node;
  }

  function planForYear() {
    const start = topic.transitionYears[displayStage.from] ?? displayStage.from;
    const transfersThisYear = year === start ? displayStage.changes || [] : [];
    const event = selected || yearEvents.find(event => topic.effects[event.id]?.fromPolity)
      || yearEvents.find(event => event.id === topic.defaultEventsByYear[year]) || yearEvents[0];
    if (!event) return null;
    const specification = topic.effects[event.id];
    if (!specification) return null;
    const { fromPolity, toPolity, preset } = specification;
    const changes = transfersThisYear.filter(change => change.fromPolity === fromPolity && change.toPolity === toPolity);
    return { event, changes, preset };
  }

  function updateChangeControl() {
    const plan = planForYear();
    changeButton.disabled = !plan;
    changeButton.setAttribute('aria-pressed', String(animation?.passes === 2 && animation.phase !== 'complete'));
    byId('change-hint').textContent = plan
      ? (plan.changes.length ? `${plan.event.title} · 疆域易手对照` : `${plan.event.title} · 事件示意`)
      : '本年暂无收录的变化对照';
  }

  function updateYearNavigation() {
    const backward = byId('year-back');
    const forward = byId('year-forward');
    backward.disabled = adjacentYear(-1) === year;
    forward.disabled = adjacentYear(1) === year;
    backward.setAttribute('aria-label', skipEmptyToggle.checked ? '上一个有事件的年份' : '上一年');
    forward.setAttribute('aria-label', skipEmptyToggle.checked ? '下一个有事件的年份' : '下一年');
  }

  function paintYear() {
    displayStage = stageFor(year);
    yearEvents = events.filter(event => event.year === year);
    byId('year-number').textContent = year;
    byId('period-name').textContent = periodFor(year);
    updateYearNavigation();
    byId('milestones').querySelectorAll('button').forEach(button => {
      if (Number(button.dataset.year) === year) button.setAttribute('aria-current', 'date');
      else button.removeAttribute('aria-current');
    });
    updateTimeline();
    updateLegend();
    buildYearEvents();
    updateReader();
    buildPins();
    updateChangeControl();
    scheduleDraw();
  }

  function goToYear(value, event = null) {
    if (!Number.isFinite(value)) return;
    stopAnimation();
    const previousYear = year;
    const boundedYear = Math.max(minimum, Math.min(maximum, Math.trunc(value)));
    year = skipEmptyToggle.checked ? nearestRecordedYear(boundedYear) : boundedYear;
    selected = event;
    placeFocus = null;
    reading = Boolean(event);
    paintYear();
    byId('announcer').textContent = `${year} 年，${yearEvents.length} 条记录${event ? `。${event.title}` : ''}`;
    if (timelinePointer === null && year !== previousYear) startChangePlayback(1);
  }

  function selectEvent(event, button) {
    if (event.year !== year) {
      goToYear(event.year, event);
      return;
    }
    stopAnimation();
    selected = event;
    placeFocus = null;
    reading = true;
    byId('events').querySelectorAll('button').forEach(item => item.setAttribute('aria-pressed', String(item.dataset.eventId === event.id)));
    updateReader();
    buildPins();
    updateChangeControl();
    scheduleDraw();
    // The event list and reader stay simultaneously available on large screens.
    if (matchMedia('(max-width: 680px)').matches && button) {
      window.scrollTo({ top: 0, behavior: reducedMotion.matches ? 'instant' : 'smooth' });
    }
  }

  function stopAnimation() {
    cancelAnimationFrame(animationFrame);
    animationFrame = 0;
    animation = null;
    byId('change-status').hidden = true;
    if (displayStage) updateChangeControl();
    scheduleDraw();
  }

  function territoryName(stage, key, value) {
    const region = stage?.regions.find(region => region.polity === key);
    return region ? polityName(region, value) : territory[key]?.name ?? key;
  }

  function updateChangeStatus() {
    const { plan, phase, pass, passes } = animation;
    const status = byId('change-status');
    const legend = byId('change-legend');
    const before = stageFor(year - 1);
    legend.replaceChildren();
    for (const change of plan.changes) {
      const row = make('b');
      row.append(swatch(territory[change.fromPolity].fill, territory[change.fromPolity].edge),
        territoryName(before, change.fromPolity, year - 1), ' → ',
        swatch(transferColor(change, 1), territory[change.toPolity].edge),
        `${territoryName(displayStage, change.toPolity, year)}新土`);
      legend.append(row);
    }
    if (!plan.changes.length) legend.append(make('b', plan.event.title));
    const note = plan.changes.length ? (phase === 'complete' || phase === 'pause' ? '易手后' : '易手前后') : (plan.preset === 'capital' ? '迁都连线示意' : '地点示意');
    byId('change-phase').textContent = phase === 'complete' ? `${note} · ${year} 年` : `${note} · 第 ${pass} 遍／共 ${passes} 遍`;
    status.hidden = false;
  }

  const playDuration = 2350;
  const repeatDelay = 2000;

  function advanceAnimation(now) {
    if (!animation) return;
    const elapsed = Math.max(0, now - animation.start);
    const cycle = playDuration + repeatDelay;
    const pass = Math.min(animation.passes, Math.floor(elapsed / cycle) + 1);
    const elapsedInPass = elapsed - (pass - 1) * cycle;
    const finished = pass === animation.passes && elapsedInPass >= playDuration;
    const phase = finished ? 'complete' : (elapsedInPass >= playDuration ? 'pause' : 'playing');
    const phaseChanged = phase !== animation.phase || pass !== animation.pass;
    const progress = phase === 'playing' ? elapsedInPass / playDuration : 1;
    const tween = Math.max(0, Math.min(1, (progress - 0.24) / 0.52));
    Object.assign(animation, { phase, pass, progress, fill: tween * tween * (3 - 2 * tween) });
    if (phaseChanged) {
      updateChangeStatus();
      updateChangeControl();
    }
    draw();
    if (!finished) animationFrame = requestAnimationFrame(advanceAnimation);
    else animationFrame = 0;
  }

  function startChangePlayback(passes) {
    const plan = planForYear();
    if (!plan) return;
    const start = performance.now();
    if (reducedMotion.matches) {
      animation = { plan, start, passes, phase: 'complete', pass: passes, progress: 1, fill: 1 };
    } else {
      animation = { plan, start, passes, phase: 'playing', pass: 1, progress: 0, fill: 0 };
      animationFrame = requestAnimationFrame(advanceAnimation);
    }
    updateChangeStatus();
    updateChangeControl();
    scheduleDraw();
  }

  function playChange() {
    const playingManually = animation?.passes === 2 && animation.phase !== 'complete';
    stopAnimation();
    if (playingManually) return;
    if (matchMedia('(max-width: 680px)').matches) window.scrollTo({ top: 0, behavior: 'instant' });
    startChangePlayback(2);
  }

  function clampView() {
    const spanX = view.base * view.zoom * (maxLon - minLon) * lonScale;
    const spanY = view.base * view.zoom * (maxLat - minLat);
    const maxX = Math.max(0, (spanX - view.width) / 2) + (view.zoom > 1 ? view.width * 0.24 : 0);
    const maxY = Math.max(0, (spanY - view.height + 27) / 2) + (view.zoom > 1 ? view.height * 0.22 : 0);
    view.x = Math.min(maxX, Math.max(-maxX, view.x));
    view.y = Math.min(maxY, Math.max(-maxY, view.y));
  }

  function updateZoomControls() {
    byId('zoom-in').disabled = view.zoom >= 3.5;
    byId('zoom-out').disabled = view.zoom <= 1;
    field.classList.toggle('can-pan', view.zoom > 1);
  }

  function zoomMap(factor, x = view.width / 2, y = view.height / 2) {
    const anchor = geographic(x, y);
    view.zoom = Math.min(3.5, Math.max(1, view.zoom * factor));
    const [nextX, nextY] = screen(anchor);
    view.x += x - nextX;
    view.y += y - nextY;
    clampView();
    updateZoomControls();
    scheduleDraw();
  }

  function resetView() {
    Object.assign(view, { zoom: 1, x: 0, y: 0 });
    updateZoomControls();
    scheduleDraw();
  }

  function focusPlace(place) {
    stopAnimation();
    selected = null;
    reading = false;
    placeFocus = place;
    paintYear();
    const [x, y] = screen(place.xy);
    if (x < 155 || y < 130 || x > view.width - 60 || y > view.height - 45) {
      view.zoom = Math.max(view.zoom, 1.45);
      const [nextX, nextY] = screen(place.xy);
      view.x += view.width * 0.53 - nextX;
      view.y += view.height * 0.49 - nextY;
      clampView();
      updateZoomControls();
    }
    scheduleDraw();
    byId('announcer').textContent = `地图地点 ${place.name}`;
  }

  function normalize(value) {
    return value.normalize('NFKC').trim().replace(/\s+/g, '').toLowerCase();
  }

  function searchYear(word) {
    const match = /^(公元前|公元|前|-)?(\d{1,6})年?$/.exec(word);
    if (!match) return null;
    return Number(match[2]) * (['公元前', '前', '-'].includes(match[1]) ? -1 : 1);
  }

  function searchFor(value) {
    const word = normalize(value);
    if (!word) return [];
    const requestedYear = searchYear(word);
    if (requestedYear !== null) {
      if (requestedYear < minimum || requestedYear > maximum) return [];
      if (skipEmptyToggle.checked && !recordedYears.has(requestedYear)) return [];
      return [{ title: `${requestedYear} 年`, detail: '跳到年份', run: () => goToYear(requestedYear) },
        ...events.filter(event => event.year === requestedYear).map(eventOption)];
    }
    const placeWord = topic.aliases.places[word] || word;
    const places = cities.filter(place => normalize(place.name).includes(placeWord));
    const placeOptions = places.map(place => ({ title: place.name, detail: '地图地点', run: () => focusPlace(place) }));
    const direct = events.filter(event => normalize(event.title).includes(word) || event.id === topic.aliases.events[word]);
    const related = events.filter(event => !direct.includes(event) && [event.location.name, ...event.places, ...(event.mapPlaces || []).map(place => place.name)].some(name => normalize(name).includes(placeWord)));
    const directOptions = direct.map(event => eventOption(event));
    const exactPlace = places.some(place => normalize(place.name) === placeWord);
    return [
      ...(exactPlace ? [...placeOptions, ...directOptions] : [...directOptions, ...placeOptions]),
      ...related.map(event => eventOption(event)),
    ].slice(0, 12);
  }

  function eventOption(event) {
    return { title: event.title, detail: `${event.year} 年 · ${event.category}`, run: () => selectEvent(event) };
  }

  function closeResults() {
    results.hidden = true;
    query.setAttribute('aria-expanded', 'false');
    query.removeAttribute('aria-activedescendant');
    activeOption = -1;
  }

  function chooseOption(index) {
    const option = options[index];
    if (!option) return;
    query.value = option.title;
    closeResults();
    query.blur();
    option.run();
  }

  function paintSearch() {
    const value = query.value.trim();
    options = searchFor(value);
    activeOption = -1;
    results.replaceChildren();
    if (!value) {
      closeResults();
      return;
    }
    if (!options.length) {
      const requestedYear = searchYear(normalize(value));
      let message = '未找到匹配结果';
      if (requestedYear !== null) {
        message = requestedYear < minimum || requestedYear > maximum
          ? `该年份待更新 · 已收录 ${minimum}–${maximum} 年`
          : `${requestedYear} 年暂无收录事件，可在设置中关闭「跳过无事件年份」。`;
      }
      const status = make('p', message);
      status.setAttribute('role', 'status');
      results.append(status);
    }
    options.forEach((option, index) => {
      const button = make('button');
      button.type = 'button';
      button.id = `result-${index}`;
      button.tabIndex = -1;
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', 'false');
      button.append(make('span', option.title), make('small', option.detail));
      button.addEventListener('mousedown', event => event.preventDefault());
      button.addEventListener('click', () => chooseOption(index));
      results.append(button);
    });
    query.setAttribute('aria-expanded', 'true');
    query.removeAttribute('aria-activedescendant');
    results.hidden = false;
  }

  query.addEventListener('input', paintSearch);
  query.addEventListener('focus', paintSearch);
  query.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape' || event.key === 'Tab') closeResults();
    if (event.key === 'Enter' && !results.hidden) {
      event.preventDefault();
      chooseOption(Math.max(0, activeOption));
    }
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && options.length) {
      event.preventDefault();
      if (results.hidden) paintSearch();
      const offset = event.key === 'ArrowDown' ? 1 : -1;
      activeOption = activeOption < 0 ? (offset === 1 ? 0 : options.length - 1) : (activeOption + offset + options.length) % options.length;
      results.querySelectorAll('button').forEach((button, index) => button.setAttribute('aria-selected', String(index === activeOption)));
      const active = byId(`result-${activeOption}`);
      query.setAttribute('aria-activedescendant', active.id);
      if (active.offsetTop < results.scrollTop) results.scrollTop = active.offsetTop;
      if (active.offsetTop + active.offsetHeight > results.scrollTop + results.clientHeight) {
        results.scrollTop = active.offsetTop + active.offsetHeight - results.clientHeight;
      }
    }
  });
  document.addEventListener('pointerdown', event => {
    if (!byId('search').contains(event.target)) closeResults();
  });
  document.addEventListener('keydown', event => {
    if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !['INPUT', 'TEXTAREA'].includes(event.target.tagName) && !byId('source-dialog').open && !settingsDialog.open) {
      event.preventDefault();
      query.focus();
      query.select();
    }
  });

  slider.addEventListener('input', () => goToYear(Number(slider.value)));
  slider.addEventListener('keydown', event => {
    if (!skipEmptyToggle.checked) return;
    const direction = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[event.key];
    if (!direction) return;
    event.preventDefault();
    const next = adjacentYear(direction);
    if (next !== year) goToYear(next);
  });
  byId('year-back').addEventListener('click', () => goToYear(adjacentYear(-1)));
  byId('year-forward').addEventListener('click', () => goToYear(adjacentYear(1)));
  byId('close-reader').addEventListener('click', () => {
    reading = false;
    updateReader();
    byId('events').querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
  });
  changeButton.addEventListener('click', playChange);
  byId('zoom-in').addEventListener('click', () => zoomMap(1.35));
  byId('zoom-out').addEventListener('click', () => zoomMap(1 / 1.35));
  byId('reset-map').addEventListener('click', resetView);
  byId('sources-button').addEventListener('click', () => {
    updateSources();
    byId('source-dialog').showModal();
  });
  byId('settings-button').addEventListener('click', () => settingsDialog.showModal());
  strongSnapToggle.addEventListener('change', () => {
    try {
      localStorage.setItem(strongSnapPreference, String(strongSnapToggle.checked));
    } catch {
      // The setting still applies for this session when storage is unavailable.
    }
    updateSliderLabel();
  });
  skipEmptyToggle.addEventListener('change', () => {
    try {
      localStorage.setItem(skipEmptyPreference, String(skipEmptyToggle.checked));
    } catch {
      // The setting still applies for this session when storage is unavailable.
    }
    if (skipEmptyToggle.checked && !recordedYears.has(year)) {
      goToYear(year);
    } else {
      updateYearNavigation();
      updateTimeline();
    }
    drawTimeline();
  });

  const fullscreen = byId('fullscreen');
  fullscreen.hidden = !document.fullscreenEnabled;
  fullscreen.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      byId('announcer').textContent = '当前窗口无法进入全屏';
    }
  });
  document.addEventListener('fullscreenchange', () => {
    fullscreen.querySelector('span').textContent = document.fullscreenElement ? '退出全屏' : '全屏';
  });

  field.addEventListener('wheel', event => {
    event.preventDefault();
    const rect = field.getBoundingClientRect();
    zoomMap(Math.exp(-event.deltaY * 0.0015), event.clientX - rect.left, event.clientY - rect.top);
  }, { passive: false });

  let drag = null;
  field.addEventListener('pointerdown', event => {
    if (event.target.closest('button') || event.button !== 0 || view.zoom <= 1 || drag) return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, startX: view.x, startY: view.y };
    field.setPointerCapture(event.pointerId);
    field.classList.add('is-panning');
  });
  field.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    view.x = drag.startX + event.clientX - drag.x;
    view.y = drag.startY + event.clientY - drag.y;
    clampView();
    scheduleDraw();
  });
  field.addEventListener('lostpointercapture', () => {
    drag = null;
    field.classList.remove('is-panning');
  });

  try {
    strongSnapToggle.checked = localStorage.getItem(strongSnapPreference) !== 'false';
    skipEmptyToggle.checked = localStorage.getItem(skipEmptyPreference) === 'true';
  } catch {
    strongSnapToggle.checked = true;
    skipEmptyToggle.checked = false;
  }
  if (skipEmptyToggle.checked) year = nearestRecordedYear(year);

  byId('current-topic').textContent = `当前专题 · ${topic.name}`;
  byId('timeline-topic').textContent = `${topic.name}专题`;
  byId('timeline-before').textContent = `${minimum} 年前`;
  byId('timeline-after').textContent = `${maximum} 年后`;
  slider.min = minimum;
  slider.max = maximum;
  buildMilestones();
  buildTicks();
  updateZoomControls();
  paintYear();
  byId('atlas').hidden = false;
  sizeMap();
  new ResizeObserver(sizeMap).observe(field);
  document.fonts.ready.then(scheduleDraw);
}

const status = document.getElementById('atlas-status');
loadTopic().then(data => {
  if (!window.AtlasEffects) throw new Error('动效脚本加载失败');
  mountAtlas(data);
  status.hidden = true;
}).catch(error => {
  document.getElementById('atlas').hidden = true;
  status.textContent = location.protocol === 'file:'
    ? '请通过本地 HTTP 服务打开此页面，浏览器需要通过 HTTP 读取独立的地图和史料文件。'
    : '地图或专题资料加载失败。请刷新页面，或检查发布目录中的数据文件。';
  console.error(error);
});

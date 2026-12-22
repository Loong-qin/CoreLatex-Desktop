import { parse } from 'parse5';

// Only extract links from individual organic results. Search boxes, sponsored
// blocks, navigation links and global page text are never source material.
const attr = (node, key) => node?.attrs?.find(item => item.name === key)?.value || '';
const hasClass = (node, key) => attr(node, 'class').split(/\s+/).includes(key);
function* walk(root) {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    if (['script', 'style', 'noscript', 'template'].includes(node.nodeName)) continue;
    yield node;
    for (let i = (node.childNodes?.length || 0) - 1; i >= 0; i--) pending.push(node.childNodes[i]);
  }
}
function first(root, predicate) {
  for (const node of walk(root)) if (predicate(node)) return node;
}
function content(root) {
  if (!root) return '';
  let text = '';
  for (const node of walk(root)) if (node.nodeName === '#text') text += node.value;
  return text.replace(/\s+/g, ' ').trim();
}
export function organicRows(html, engine) {
  const rows = [];
  const yahoo = engine === 'yahoo';
  for (const block of walk(parse(html))) {
    if (!hasClass(block, yahoo ? 'Algo' : 'res-list')) continue;
    if (!yahoo && attr(block, 'data-result-type') && attr(block, 'data-result-type') !== 'normal') continue;
    const heading = first(block, node => node.nodeName === 'h3' && (!yahoo || hasClass(node, 'sw-Card__titleMain')));
    if (!heading) continue;
    const anchor = yahoo ? heading.parentNode : first(heading, node => node.nodeName === 'a');
    if (anchor?.nodeName !== 'a') continue;
    const url = (!yahoo && attr(anchor, 'data-mdurl')) || attr(anchor, 'href');
    let host;
    try { host = new URL(url).hostname; } catch { continue; }
    if (/(^|\.)(?:search\.yahoo\.co\.jp|www\.so\.com|so\.com)$/i.test(host)) continue;
    const snippet = first(block, node => yahoo ? hasClass(node, 'sw-Card__summary')
      : hasClass(node, 'res-desc') || hasClass(node, 'res-rich'));
    rows.push({ title: content(heading), url, snippet: content(snippet) });
    if (rows.length >= 40) break;
  }
  return rows;
}

// Structured providers are optional candidate sources. An unsupported query,
// unknown place or failed lookup continues to the unchanged general search.
function cityQuery(query) {
  const match = query.trim().match(/^(?:请问|查询|查看)?\s*(?:(?:今天|今日|明天|实时|当前|现在)\s*)?([\p{Script=Han}·]{2,12}?)\s*(?:市)?(?:的|\s|今天|今日|明天|实时|当前|现在|未来|一周)*(?:天气|气温|温度)(?:预报|情况|如何|怎么样|实时|今天|今日|明天|现在|\s|[?？])*$/u);
  if (match) return { name:match[1], language:'zh' };
  const english = query.match(/^(?:current\s+)?weather\s+(?:in\s+)?([a-z][a-z '.-]{1,45}?)(?:\s+today)?[?]?$/i)
    || query.match(/^([a-z][a-z '.-]{1,45}?)\s+(?:current\s+)?weather(?:\s+today)?[?]?$/i);
  return english && { name:english[1].trim(), language:'en' };
}

async function forecast(city, json) {
  const geocode = 'https://geocoding-api.open-meteo.com/v1/search?' + new URLSearchParams({
    name:city.name, count:'5', language:city.language, format:'json',
  });
  const { results = [] } = await json(geocode);
  const places = results.filter(r => r.name?.toLowerCase() === city.name.toLowerCase() &&
    Number.isFinite(r.latitude) && Number.isFinite(r.longitude) && Math.abs(r.latitude) <= 90 && Math.abs(r.longitude) <= 180);
  const place = places[0];
  if (!place) return [];
  const url = 'https://api.open-meteo.com/v1/forecast?' + new URLSearchParams({
    latitude:String(place.latitude), longitude:String(place.longitude), timezone:'auto',
    current:'temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m',
    daily:'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max', forecast_days:'7',
  });
  const report = await json(url);
  const current = report.current;
  if (!current?.time || !report.timezone || !Number.isFinite(current.temperature_2m) ||
      !Number.isFinite(report.latitude) || !Number.isFinite(report.longitude) ||
      Math.abs(report.latitude - place.latitude) > 0.5 || Math.abs(report.longitude - place.longitude) > 0.5) return [];
  const location = [...new Set([place.name, place.admin1, place.country].filter(Boolean))].join(', ');
  const title = location + (city.language === 'zh' ? ' · 实时天气、气温与七日预报' : ' · Current weather and 7-day forecast') + ' | Open-Meteo';
  const snippet = current.time + ' (' + report.timezone + ') · ' + current.temperature_2m + ' ' +
    (report.current_units?.temperature_2m || '°C') + ' · ' + (city.language === 'zh' ? '天气模型估算，以来源标注时间为准' : 'Weather model estimate');
  return [{ title, url, snippet }];
}

const asJson = load => async url => JSON.parse((await load(url, 'application/json')).text);

export function structuredProvider(query, identities) {
  if (/\b(?:site|filetype|inurl|intitle):/i.test(query)) return null;
  if (identities.size === 1) {
    const [id] = identities;
    if (id.startsWith('arxiv:')) {
      const identifier = id.slice(6);
      const url = 'https://arxiv.org/abs/' + identifier;
      return { engine:'arxiv', run:async load => {
        const { text } = await load(url, 'text/html');
        const doc = parse(text);
        const title = content(first(doc, n => n.nodeName === 'title'));
        if (!title.toLowerCase().includes('[' + identifier + ']')) return [];
        return [{ url, title, snippet:content(first(doc, n => n.nodeName === 'blockquote' && hasClass(n, 'abstract'))) }];
      } };
    }
    if (id.startsWith('doi:')) {
      const doi = id.slice(4);
      return { engine:'crossref', run:async load => {
        const { message } = await asJson(load)('https://api.crossref.org/works/' + encodeURIComponent(doi));
        if (!message?.title?.[0] || message.DOI?.toLowerCase() !== doi) return [];
        return [{ title:message.title[0], url:'https://doi.org/' + doi, snippet:'DOI ' + message.DOI + ' · ' + (message.publisher || '') }];
      } };
    }
  }
  if (identities.size) return null;
  const city = cityQuery(query);
  if (city) return { engine:'openmeteo', run:load => forecast(city, asJson(load)) };
  if (/\b(?:latex|ctan|tex)\b|宏包/i.test(query) && /(?:\b(?:package|manual|documentation|docs?|ctan)\b|文档|宏包|手册)/i.test(query)) {
    const names = (query.match(/[a-z][a-z0-9_-]*/ig) || []).filter(name =>
      !/^(?:the|for|of|latex|tex|ctan|official|package|manual|documentation|docs?|guide|pdf)$/i.test(name));
    if (names.length === 1 && names[0].length <= 64) {
      const name = names[0].toLowerCase();
      return { engine:'ctan', run:async load => {
        const data = await asJson(load)('https://ctan.org/json/2.0/pkg/' + name);
        if (data.id?.toLowerCase() !== name || !data.name) return [];
        return [{ title:'CTAN: ' + data.name + ' package — ' + (data.caption || ''), url:'https://ctan.org/pkg/' + name,
          snippet:(data.descriptions?.[0]?.text || data.caption || '') }];
      } };
    }
  }
  return null;
}

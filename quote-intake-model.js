/* Pure quote-intake helpers. Browser: TK_QUOTE_INTAKE; CommonJS: require().
 * Source answers are data, never HTML. Matching is advisory; review rows must
 * not be automatically selected. No prices are inferred from the catalog.
 * formatDetails lines: {name, price, selected?}; price is the edited line total.
 * Also accepts {name,total} or {name,unitPrice,quantity|qty}.
 * Templates accept only {{name}}, {{phone}}, {{email}}, {{address}},
 * {{propertyType}}, {{urgency}}, {{received}}, {{items}}, {{total}}, {{reminder}}.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.TK_QUOTE_INTAKE_MODEL = api; root.TK_QUOTE_INTAKE = api; }
})(typeof window === 'object' ? window : globalThis, function () {
  'use strict';
  const text = value => typeof value === 'string' ? value :
    typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
  const key = value => text(value).toLowerCase().replace(/[^a-z0-9]/g, '');
  const normalize = value => text(value).toLowerCase().replace(/[_/()+&-]/g, ' ')
    .replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
  const serviceField = label => /^(?:services?|requestedservices?|servicesrequested|servicesrequired|servicerequired|selectservices?(?:required)?|whatservicesdoyou(?:require|need)|whatwouldyoulikecleaned|customerrequest)$/.test(key(label)) || /^listcleaningservices/.test(key(label));
  // Explicit window-type questions only, never a generic service question
  // whose offered examples happen to include windows.
  const windowField = label => /^(?:select)?window(?:cleaning)?type$/.test(key(label)) ||
    /^(?:which|what)(?:typeof)?window(?:cleaning)?(?:type|wouldyoulike|doyouneed)$/.test(key(label));
  function fieldRows(fields) {
    const rows = [];
    const entries = Array.isArray(fields) ? fields.map(field =>
      [field?.label ?? field?.name, field?.answer ?? field?.values]) :
      fields && typeof fields === 'object' ? Object.entries(fields) : [];
    entries.forEach(([label, values]) => {
      if (typeof label !== 'string' || !label.trim()) return;
      (Array.isArray(values) ? values : [values]).forEach(answer => {
        if ((typeof answer === 'string' && answer.trim()) ||
            (typeof answer === 'number' && Number.isFinite(answer)) || typeof answer === 'boolean') {
          rows.push({label, answer});
        }
      });
    });
    return rows;
  }
  function noteRows(notes) {
    if (typeof notes !== 'string' || !notes.trim()) return [];
    // The suffix is booking provenance, not customer text. Unlike the display
    // reader, do not humanize labels, trim values, or replace underscores.
    const source = notes.split(/\s*·\s*Submitted via online quote tool\b/)[0];
    const rows = [];
    let label = 'Notes', parts = [];
    const flush = () => { const answer = parts.join('\n'); if (answer.trim()) rows.push({label, answer}); };
    source.split(/\r?\n/).forEach(line => {
      if (line.trim() === 'Submitted via online quote tool') return;
      const match = /^([A-Za-z][^:\n]*):[ \t]?(.*)$/.exec(line);
      if (match && !/^https?$/i.test(match[1]) && !/\d:\d/.test(line)) { flush(); label = match[1]; parts = [match[2]]; }
      else parts.push(line);
    });
    flush();
    return rows;
  }
  function originalAnswers(record) {
    if (!record || typeof record !== 'object') return [];
    const submitted = fieldRows(record.formAnswers);
    if (submitted.length) return submitted;
    const meta = fieldRows(record.field_data);
    if (meta.length) return meta;
    return noteRows(record.notes || record.customer?.notes || record.jobNotes);
  }
  function enquiry(record={}) {
    // Prefer saved fields, then submitted answers, then older labelled notes.
    // Read each field independently: a partial form must not hide legacy answers.
    const rows=[...fieldRows(record.formAnswers),...fieldRows(record.field_data),
      ...noteRows(record.notes),...noteRows(record.customer?.notes),...noteRows(record.jobNotes)];
    const provided=value=>{const v=text(value).trim();return /^(?:not provided|not specified|unknown|n\/?a)$/i.test(v)?'':v;};
    const answer=pattern=>provided(rows.find(row=>pattern.test(key(row.label))&&provided(row.answer))?.answer);
    const readable=value=>{const v=value.replace(/_+/g,' ').replace(/\s+/g,' ').trim();return v?v[0].toUpperCase()+v.slice(1):'';};
    return {
      propertyType:readable(provided(record.propertyType)||answer(/^(?:propertytype|residentialorcommercial|customertype)$/)),
      urgency:readable(provided(record.urgency)||answer(/^(?:urgency|timing|timeframe|howurgentisyourrequest|howsoondoyouneeditdone|howsoondoyouneedthisdone|whendoyouneedthisdone|whendoyouneeditdone|whenwouldyoulikethisdone|whenwouldyouliketheworkdone)$/))
    };
  }
  const families = [
    ['house', ['house', 'home', 'housewash', 'house wash', 'house clean', 'exterior wash']],
    ['roof', ['roof', 'roofwash', 'rooftreatment', 'roof wash', 'roof cleaning', 'roof treatment', 'moss removal']],
    ['window', ['window', 'windows', 'windowclean', 'window cleaning']],
    ['driveway', ['driveway', 'driveways', 'concrete', 'pavers']],
    ['patio', ['patio', 'patios', 'courtyard']],
    ['deck', ['deck', 'decks', 'decking']],
    ['fence', ['fence', 'fences', 'fencing']],
    ['gutter', ['gutter', 'gutters', 'guttering', 'spouting']],
    ['solar', ['solar panel', 'solar panels']],
    ['spider', ['spider', 'spiders']]
  ];
  function hasPhrase(source, phrase) { return (' ' + source + ' ').includes(' ' + phrase + ' '); }
  function familyOf(value) {
    const source = normalize(value);
    return families.find(([, aliases]) => aliases.some(alias => hasPhrase(source, alias)))?.[0];
  }
  function distance(a, b) {
    if (a === b) return 0;
    if (Math.abs(a.length - b.length) > 1) return 2;
    if (a.length === b.length) {
      const diff = [...a].map((c, i) => c === b[i] ? -1 : i).filter(i => i >= 0);
      if (diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]]) return 1;
    }
    let prev = Array.from({length:b.length + 1}, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const next = [i];
      for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j-1]+1, prev[j]+1, prev[j-1]+(a[i-1]===b[j-1]?0:1));
      prev = next;
    }
    return prev[b.length];
  }
  function phraseScore(source, alias) {
    if (!alias) return 0;
    if (hasPhrase(source, alias)) return 1;
    const target = alias.split(' '), words = source.split(' ');
    for (let i = 0; i <= words.length - target.length; i++) {
      let edits = 0;
      for (let j = 0; j < target.length; j++) {
        const a = words[i+j], b = target[j];
        edits += a === b ? 0 : Math.min(a.length,b.length) >= 4 ? distance(a,b) : 2;
      }
      if (edits === 1) return 0.78;
    }
    return 0;
  }
  function windowScope(value) {
    const s = normalize(value);
    const outside = /\b(?:outside|exterior|external)\b/.test(s) || /exteriorinterior|interiorexterior/.test(s);
    const inside = /\b(?:inside|interior|internal)\b/.test(s) || /exteriorinterior|interiorexterior/.test(s);
    return /\bboth\b/.test(s) || (outside && inside) ? 'both' : outside ? 'outside' : inside ? 'inside' : '';
  }
  function matchServices(record, catalog) {
    if (!record || !Array.isArray(catalog)) return [];
    const candidates = catalog.filter(s => s && s.id != null && typeof s.name === 'string').map(s => {
      const aliases = [s.name, ...(Array.isArray(s.aliases) ? s.aliases : [])].map(normalize).filter(Boolean);
      const family = aliases.map(familyOf).find(Boolean);
      return {service:s, aliases, family, scope:windowScope(s.name)};
    });
    const rows = originalAnswers(record).filter(row => serviceField(row.label) || windowField(row.label) ||
      /^(?:notes|message|messages|jobdetails|additionalinfo(?:rmation)?|comments?|customernotes|request|enquirymessage|howcanwehelp|tellusaboutyourjob|leaveusamessage)$/.test(key(row.label)));
    (Array.isArray(record.requestedServices) ? record.requestedServices : []).forEach(s => {
      const answer = typeof s === 'string' ? s : s?.name || s?.label;
      if (typeof answer === 'string' && !rows.some(row => row.answer === answer)) rows.push({label:'Requested services',answer});
    });
    // Legacy notes are parsed as fields; offered question text is never searched.
    if (fieldRows(record.formAnswers).length || fieldRows(record.field_data).length || record.jobNotes) {
      [record.notes || record.customer?.notes, record.jobNotes].flatMap(noteRows).filter(row => serviceField(row.label)).forEach(row => {
        if (!rows.some(r => r.answer === row.answer)) rows.push(row);
      });
    }
    const results = new Map(), excluded = new Set();
    const exclude = clause => {
      candidates.forEach(candidate => {
        const aliases = candidate.family ? [...candidate.aliases, ...families.find(([f]) => f === candidate.family)[1]] : candidate.aliases;
        if (aliases.some(alias => phraseScore(clause,alias))) excluded.add(candidate.service.id);
      });
    };
    const add = result => {
      const id = result.serviceId == null ? 'unresolved:' + result.matchedText : result.serviceId;
      const previous = results.get(id);
      if (!previous || (previous.review && !result.review) || result.confidence > previous.confidence && previous.review === result.review) results.set(id, result);
    };
    rows.forEach(row => {
      const raw = text(row.answer), source = normalize(raw);
      if (!source) return;
      if (/^(?:outside|inside|both|exterior|interior|yes|no)(?: only)?$/.test(source) && !windowField(row.label)) {
        if (source !== 'no') add({serviceId:null,name:'Clarify requested service',matchedText:raw,confidence:0,review:true});
        return;
      }
      let negative = false;
      // Negation carries through lists, but an explicit positive clause resets it.
      const matchingText = raw.replace(/\b(inside|outside|interior|exterior)\s*(?:and|or|&|\+|\/)\s*(inside|outside|interior|exterior)\b/gi,'$1 $2');
      matchingText.split(/([,;\n.!?]+|\b(?:but|however|then|and|or)\b)/i).forEach(part => {
        if (/^(?:but|however|then)$/i.test(part)) { negative = false; return; }
        let clause = normalize(part);
        if (!clause) return;
        if (/^(?:please|also|just|only|i want|we want|i need|we need|need|want|include|and please)\b/.test(clause)) negative = false;
        if (/\b(?:no|not|without|exclude|excluding|except|dont|doesnt|do not|not required|not needed|already cleaned|already done)\b/.test(clause) && !/\bnot only\b/.test(clause)) {
          // Handle positive service before a negation in the same sentence.
          const split = /\b(?:and )?(?:no|not|without|exclude|excluding|except|dont|do not)\b/.exec(clause);
          if (split && split.index > 0 && !/\b(?:not (?:required|needed|necessary)|already (?:cleaned|done))\b/.test(clause)) scan(clause.slice(0,split.index), false);
          exclude(split && split.index > 0 && !/\bnot (?:required|needed|necessary)\b/.test(clause) ? clause.slice(split.index) : clause);
          negative = true; return;
        }
        if (!negative) scan(clause, windowField(row.label));
        else exclude(clause);
      });
      function scan(clause, windowQuestion) {
        const scope = windowScope(clause);
        const hits = candidates.flatMap(c => {
          let score = Math.max(0, ...c.aliases.map(alias => phraseScore(clause, alias)));
          if (c.family) {
            const builtins = families.find(([family]) => family === c.family)[1];
            // Generic catalog keywords such as wash/exterior must not infer a different asset.
            if (!builtins.some(alias => phraseScore(clause,alias)) && !(windowQuestion && c.family==='window')) return [];
            score = Math.max(score, ...builtins.map(alias => phraseScore(clause, alias) * 0.95));
          }
          if (windowQuestion && c.family === 'window' && scope) score = Math.max(score,0.95);
          if (c.family === 'window' && !windowQuestion && !phraseScore(clause,'window') && !phraseScore(clause,'windows') && !phraseScore(clause,'windowclean')) return [];
          if (!score) return [];
          if (c.family === 'window' && scope && c.scope && scope !== c.scope && !(scope === 'both' && c.scope !== 'both')) return [];
          if (c.family === 'roof') {
            const treatment = /treat|moss/.test(clause), clean = /clean|wash/.test(clause);
            const treatmentOnly = /treat/.test(normalize(c.service.name)) && !/clean|wash/.test(normalize(c.service.name));
            const cleanOnly = /clean|wash/.test(normalize(c.service.name)) && !/treat/.test(normalize(c.service.name));
            if ((treatment && !clean && cleanOnly) || (clean && !treatment && treatmentOnly)) return [];
          }
          return [{...c,score}];
        });
        hits.forEach(hit => {
          const peers = hits.filter(other => other.family === hit.family && other.service.id !== hit.service.id);
          const ambiguous = peers.length > 0 && !(hit.family === 'window' && scope === 'both' && hit.scope && hit.scope !== 'both' && peers.every(p => p.scope && p.scope !== hit.scope && p.scope !== 'both'));
          add({serviceId:hit.service.id,name:hit.service.name,matchedText:raw,confidence:ambiguous ? Math.min(hit.score,0.6) : hit.score,
            review:ambiguous || hit.score < 0.85 || /\b(?:maybe|perhaps|possibly|unsure|opinion|inspect|check|not only)\b/.test(clause)});
        });
      }
    });
    return Array.from(results.values()).filter(result => !excluded.has(result.serviceId));
  }
  function received(value) {
    if (value == null || value === '') return '';
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return '';
    const parts = new Intl.DateTimeFormat('en-NZ', {timeZone:'Pacific/Auckland',day:'numeric',month:'short',year:'numeric',hour:'numeric',minute:'2-digit',hour12:true}).formatToParts(date);
    const p = type => parts.find(part => part.type === type)?.value.toLowerCase() || '';
    return p('day')+' '+p('month')+' '+p('year')+', '+p('hour')+':'+p('minute')+' '+p('dayPeriod').replace(/\W/g,'');
  }
  const money = cents => '$' + (cents/100).toLocaleString('en-NZ',{minimumFractionDigits:2,maximumFractionDigits:2});
  function formatDetails(record, lines, options) {
    record = record || {}; options = options || {};
    const answers = originalAnswers(record);
    const answer = pattern => text(answers.find(row => pattern.test(key(row.label)))?.answer);
    const customer = record.customer || {};
    const context = enquiry(record);
    const data = {
      name:text(record.name || customer.name) || answer(/^(?:fullname|name|yourname|contactname)$/),
      phone:text(record.phone || customer.phone) || answer(/^(?:phone|phonenumber|mobile|mobilenumber)$/),
      email:text(record.email || customer.email) || answer(/^(?:email|emailaddress)$/),
      address:text(record.address || customer.address) || answer(/^(?:address|streetaddress|propertyaddress|selectanaddress|jobaddress)$/),
      propertyType:context.propertyType,
      urgency:context.urgency,
      received:received(record.requestSubmittedAt ?? record.submittedAt ?? record._submittedAt ?? record.receivedAt ?? record.createdAt ?? record.created_at),
      reminder:typeof options.reminder === 'string' ? options.reminder : ''
    };
    // Human-readable context only. Exact submitted strings remain in originalAnswers.
    ['propertyType','urgency'].forEach(k => { data[k] = data[k].replace(/_/g,' '); if (data[k]) data[k] = data[k][0].toUpperCase() + data[k].slice(1); });
    let total = 0;
    data.items = (Array.isArray(lines) ? lines : []).filter(line => line && line.selected !== false).map(line => {
      const value = line.price ?? line.total ?? (line.unitPrice != null ? Number(line.unitPrice) * Number(line.quantity ?? line.qty ?? 1) : null);
      if (value == null || (typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '' || !Number.isFinite(Number(value)) || Number(value) < 0) throw new TypeError('Each selected line needs a valid edited price');
      const cents = Math.round((Number(value) + Number.EPSILON) * 100);
      if (!Number.isSafeInteger(cents) || !Number.isSafeInteger(total+cents)) throw new RangeError('Edited price exceeds supported range');
      total += cents;
      return '- ' + text(line.name || line.label) + ': ' + money(cents);
    }).join('\n');
    data.total = money(total);
    const template = options.template == null ?
      'Name: {{name}}\nPhone: {{phone}}\nEmail: {{email}}\nAddress: {{address}}\nProperty type: {{propertyType}}\nUrgency: {{urgency}}\nReceived: {{received}}\n\nServices & prices (incl. GST):\n{{items}}\nTotal (incl. GST): {{total}}' + (data.reminder ? '\n{{reminder}}' : '') : options.template;
    if (typeof template !== 'string') throw new TypeError('Template must be plain text');
    const output = template.replace(/\{\{([^{}]+)\}\}/g, (_, name) => {
      if (!Object.prototype.hasOwnProperty.call(data,name)) throw new TypeError('Unknown template field: '+name);
      return data[name];
    });
    return output + ((options.attemptedCall ?? record.quoteIntake?.attemptedCall) ? '\nDID NOT ANSWER PHONE' : '');
  }
  function formatMessage(record,lines,options={}) {
    const first=text(record?.name||record?.customer?.name).trim().split(/\s+/)[0]||'there';
    const who=text(options.operator).trim().split(/\s+/)[0]||'the team';
    const company=text(options.company).trim()||'our team';
    // Reuse details' edited-price validation and cent arithmetic, not catalog rates.
    const prices=formatDetails({},lines,{template:'{{items}}\nTotal: {{total}} INC GST',attemptedCall:false})
      .replace(/^- /gm,'').replace(/\.00(?=\n| INC GST|$)/g,'');
    const attempted=options.attemptedCall ?? record?.quoteIntake?.attemptedCall;
    return `Hey ${first},\n\nIt's ${who} from ${company}. ${attempted?'Just tried giving you a quick call about getting your place cleaned up.':'Just getting in-touch about getting your place cleaned up.'}\n\nHere's what we're looking at:\n${prices}\n\nWe'd love to get your place looking fresh for summer!\nHow does that sound? Happy to find a day that works for you.\n\nCheers,\n${who}`;
  }
  return {originalAnswers,enquiry,matchServices,formatDetails,formatMessage};
});

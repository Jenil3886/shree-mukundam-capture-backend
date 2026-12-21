import type { IssuedContent } from './quotationContent.js';

const esc = (value: string | number) =>
  String(value).replace(
    /[&<>"']/g,
    (mark) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        mark
      ]!,
  );
const money = (paise: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: paise % 100 ? 2 : 0,
    maximumFractionDigits: 2,
  }).format(paise / 100);
const date = (value: string) =>
  new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(value));
function when(value: string, timeZone: string) {
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone,
  }).format(new Date(value));
}
const table = (head: string[], rows: string[][]) =>
  '<table class="' +
  (head.at(-1) === 'Amount' ? 'money' : 'scope') +
  '"><thead><tr>' +
  head.map((title) => '<th scope="col">' + esc(title) + '</th>').join('') +
  '</tr></thead><tbody>' +
  rows
    .map(
      (row) =>
        '<tr>' +
        row.map((value) => '<td>' + esc(value) + '</td>').join('') +
        '</tr>',
    )
    .join('') +
  '</tbody></table>';

function rateCard(standard: IssuedContent['standard']) {
  if (!standard) return '';
  const groups = new Map<string, typeof standard.rates>();
  for (const rate of standard.rates) {
    const group = groups.get(rate.category) ?? [];
    group.push(rate);
    groups.set(rate.category, group);
  }
  const cards = Array.from(
    groups,
    ([category, rates]) =>
      '<h3>' +
      esc(category) +
      '</h3>' +
      table(
        ['Service', 'Specifications', 'Rate'],
        rates.map((r) => [
          r.name,
          r.details,
          r.price === null
            ? 'Price on request · ' + r.unit
            : money(r.price) + ' / ' + r.unit,
        ]),
      ),
  ).join('');
  return (
    '<section class="rate-card' +
    (standard.rates.length <= 6 ? ' concise' : '') +
    '"><h2>Additional Services &amp; Enhancements</h2><p class="upgrade">' +
    esc(standard.notice) +
    '</p>' +
    cards +
    '</section>'
  );
}
function businessPages(standard: IssuedContent['standard']) {
  if (!standard) return '';
  return (
    '<section class="policies"><h2>Standard terms &amp; conditions</h2>' +
    standard.sections
      .slice(0, -2)
      .map(
        (s) =>
          '<h3>' +
          esc(s.heading) +
          '</h3><p class="long">' +
          esc(s.text) +
          '</p>',
      )
      .join('') +
    '</section>' +
    standard.sections
      .slice(-2)
      .map(
        (s) =>
          '<section><h2>' +
          esc(s.heading) +
          '</h2><p class="long">' +
          esc(s.text) +
          '</p></section>',
      )
      .join('')
  );
}
export function quotationBody(q: IssuedContent, logo?: string, portal = false) {
  const photo = (p: { alt: string; jpeg: string }) =>
    portal
      ? '<canvas role="img" aria-label="' +
        esc(p.alt) +
        '" data-photo="' +
        esc(p.jpeg) +
        '"></canvas>'
      : '<img alt="' + esc(p.alt) + '" src="' + esc(p.jpeg) + '">';
  const info = (item: IssuedContent['pricing']['lines'][number]) =>
    [item.name, item.scope, item.description, item.details, item.duration]
      .filter(Boolean)
      .join(' · ');
  const illustrated = q.pricing.lines.filter(
    (l) => l.photo && l.treatment !== 'optional',
  );

  const compact =
    q.events.length === 1 &&
    q.outputs.length <= 3 &&
    q.pricing.lines.length <= 3 &&
    q.terms.reduce((sum, term) => sum + term.text.length, 0) < 420;
  const priceRows = q.pricing.lines
    .filter((item) => item.treatment !== 'optional')
    .map((item) => [
      info(item),
      item.treatment === 'included'
        ? 'Included'
        : item.quantity + ' × ' + money(item.unitPaise) + ' / ' + item.unit,
      item.treatment === 'included' ? 'Included' : money(item.quotedPaise),
    ]);
  priceRows.unshift(['Coverage package', '', money(q.pricing.basePaise)]);
  if (q.pricing.discountPaise)
    priceRows.push(['Discount', '', '−' + money(q.pricing.discountPaise)]);
  if (q.pricing.taxPaise)
    priceRows.push(['Applicable tax', '', money(q.pricing.taxPaise)]);
  const upgrades = q.pricing.lines.filter(
    (item) => item.treatment === 'optional',
  );
  const contact =
    q.proposal?.contacts === false
      ? []
      : [
          q.proposal?.instagram && [q.proposal.instagram, 'Instagram'],
          q.proposal?.youtube && [q.proposal.youtube, 'YouTube'],
          q.proposal?.maps && [q.proposal.maps, 'Google Maps'],
          q.studio.phone && ['tel:' + q.studio.phone, q.studio.phone],
          q.studio.email && ['mailto:' + q.studio.email, q.studio.email],
          q.studio.whatsapp && [
            'https://wa.me/' + q.studio.whatsapp,
            'WhatsApp',
          ],
          q.studio.website && [q.studio.website, 'Studio website'],
        ].filter((item): item is string[] => Array.isArray(item));
  const opening = `    <header class="masthead">
      <div>${portal && q.studio.logo ? `<canvas class="wordmark" role="img" aria-label="${esc(q.studio.name)}" data-photo="${esc(q.studio.logo)}"></canvas>` : logo ? `<img class="wordmark" alt="${esc(q.studio.name)}" src="${esc(logo)}">` : `<strong class="wordmark-text">${esc(q.studio.name)}</strong>`}</div>
      <div class="reference"><span>Photography quotation</span><strong>${esc(q.number)} · Revision ${q.revision}</strong></div>
    </header>
    <section class="intro">
      <div><p class="label">Prepared for ${esc(q.client.name)}</p><h1>${esc(q.title)}</h1>${q.studio.legalName ? '<p class="dates">Issued by ' + esc(q.studio.legalName) + '</p>' : ''}
      ${q.client.organization ? '<p>' + esc(q.client.organization) + '</p>' : ''}
      <p class="dates">Issued ${esc(when(q.issuedAt, q.timezone))}<br>Valid through ${esc(new Intl.DateTimeFormat('en-IN', { dateStyle: 'long', timeZone: q.timezone }).format(Date.parse(q.expiresAt) - 1))} · ${esc(q.timezone)}</p></div>
      <div class="investment"><span class="label">Total investment</span><strong>${esc(money(q.pricing.totalPaise))}</strong></div>
    </section>
    <section><h2>Event coverage</h2>${q.events
      .map(
        (event) => `<div class="event"><h3>${esc(event.name)}</h3>
      <p>${esc(date(event.date))}${event.endDate !== event.date ? ' – ' + esc(date(event.endDate)) : ''} · ${esc(event.time)} · ${esc(event.venue)}</p>
      <p>${esc(event.coverage.join(' · '))}</p>
      ${event.crew.length ? '<p><strong>Crew</strong> · ' + esc(event.crew.map((crew) => crew.quantity + ' × ' + crew.label).join(' · ')) + '</p>' : ''}
      ${
        event.requirements.length
          ? '<ul>' +
            event.requirements
              .map(
                (item) =>
                  `<li>${esc(
                    [
                      item.quantity + ' × ' + item.name,
                      item.variant,
                      item.specifications,
                    ]
                      .filter(Boolean)
                      .join(' · '),
                  )}</li>`,
              )
              .join('') +
            '</ul>'
          : ''
      }
    </div>`,
      )
      .join('')}</section>`;
  const formatted = ['shree-editorial-8', 'shree-editorial-9'].includes(q.templateVersion);
  const revisedPdf =
    (formatted || q.templateVersion === 'shree-editorial-7') && !portal;
  if (
    formatted ||
    q.templateVersion === 'shree-editorial-6' ||
    q.templateVersion === 'shree-editorial-7'
  )
    return simplifiedBody(q, opening, contact, photo, revisedPdf, formatted);
  return `<article class="proposal ${compact ? 'compact' : 'detailed'}">
    ${opening}
    <section><h2>Deliverables & timelines</h2>
      ${table(
        ['Deliverable', 'Scope & specifications', 'Delivery'],
        q.outputs.map((output) => [
          output.quantity + ' ' + output.unit + ' · ' + output.name,
          [
            output.description,
            output.scope,
            ...output.specifications.map(
              ({ label, value }) =>
                label[0].toUpperCase() + label.slice(1) + ': ' + value,
            ),
            output.dependencies && 'Client input: ' + output.dependencies,
          ]
            .filter(Boolean)
            .join('\n'),
          [
            output.deliveryMethod,
            output.deadline,
            output.galleryAccessDays !== null &&
              'Gallery: ' + output.galleryAccessDays + ' days after delivery',
            output.retentionDays !== null &&
              'Studio retention: ' +
                output.retentionDays +
                ' days after delivery',
          ]
            .filter(Boolean)
            .join('\n'),
        ]),
      )}
    </section>
    <section><div class="${priceRows.length <= 10 ? 'keep-price' : ''}"><h2>Pricing & investment</h2>
      ${table(['Service', 'Basis', 'Amount'], priceRows)}
      <p class="total">Total payable <strong>${esc(money(q.pricing.totalPaise))}</strong></p>${q.taxStatement ? '<p class="dates">' + esc(q.taxStatement) + '</p>' : ''}</div>
      ${illustrated.map((l) => '<figure>' + photo(l.photo!) + '<figcaption>' + esc(l.name) + '</figcaption></figure>').join('')}
    </section>
    <section><h2>Payment schedule</h2>
      ${table(
        ['Milestone', 'Basis & due', 'Amount'],
        q.milestones.map((item) => [
          item.name,
          item.due + ' · ' + item.basis,
          money(item.amountPaise),
        ]),
      )}
    </section>
    ${upgrades.length ? '<section><h2>Optional upgrades</h2><p class="upgrade">Not included in the payable total. Request a revision to add a service.</p>' + upgrades.map((l) => '<div class="offer">' + (l.photo ? photo(l.photo) : '') + '<div><strong>' + esc(l.name) + '</strong><p>' + esc([l.scope, l.description, l.details, l.duration].filter(Boolean).join(' · ')) + '</p></div><b>' + esc(l.onRequest ? 'Price on request' : money(l.quotedPaise)) + '<small>' + esc(l.quantity + ' × ' + (l.onRequest ? '' : money(l.unitPaise) + ' / ') + l.unit) + '</small></b></div>').join('') + '</section>' : ''}
    ${
      q.terms.length
        ? '<section><h2>' +
          (q.standard ? 'Event-specific terms' : 'Terms & conditions') +
          '</h2>' +
          q.terms
            .map(
              (clause) =>
                '<h3>' +
                esc(clause.topic) +
                '</h3><p class="long">' +
                esc(clause.text) +
                '</p>',
            )
            .join('') +
          '</section>'
        : ''
    }
    ${
      q.disclosure || q.exclusions
        ? '<section><h2>Notes & exclusions</h2>' +
          [q.disclosure, q.exclusions]
            .filter(Boolean)
            .map((value) => '<p class="long">' + esc(value) + '</p>')
            .join('') +
          '</section>'
        : ''
    }
    ${q.proposal?.sections.map((block) => '<section><h2>' + esc(block.heading) + '</h2><p class="long">' + esc(block.text) + '</p></section>').join('') ?? ''}
    ${q.proposal?.photos.length ? '<section><h2>Selected work</h2><div class="portfolio">' + q.proposal.photos.map(photo).join('') + '</div></section>' : ''}
    ${rateCard(q.standard)}
    ${businessPages(q.standard)}
    <footer><h2>Acceptance</h2><p>Review this revision using the private link provided by the studio. Acceptance records the agreement. The studio will confirm the booking separately.</p>
      <div class="contacts">${contact.map(([href, text]) => `<a href="${esc(href)}">${esc(text)}</a>`).join('')}</div>
    </footer>
  </article>`;
}

function simplifiedBody(
  q: IssuedContent,
  opening: string,
  contacts: string[][],
  photo: (p: { alt: string; jpeg: string }) => string,
  revisedPdf: boolean,
  formatted: boolean,
) {
  const row = (label: string, amount: string, detail = '', priceDetail = '') =>
    `<div class="row"><div>${esc(label)}${detail ? '<small class="detail">' + esc(detail) + '</small>' : ''}</div><strong>${esc(amount)}${priceDetail ? '<small>' + esc(priceDetail) + '</small>' : ''}</strong></div>`;
  const inline = (value: string) =>
    formatted
      ? esc(value).replace(
          /(?:\*\*([^*]+)\*\*|__([^_]+)__)/g,
          (_match, stars, underscores) =>
            '<strong>' + (stars ?? underscores) + '</strong>',
        )
      : esc(value);
  const formattedText = (value: string) =>
    value
      .split(/\r?\n/)
      .map((line) => inline(line.replace(/^\s*(?:#{1,6}|[-*+])\s+/, '')))
      .join('\n');
  const list = (text: string) =>
    '<ul class="clean-list">' +
    text
      .split(/\n+/)
      .filter((line) => line.trim())
      .map(
        (line) =>
          '<li>' +
          (formatted
            ? formattedText(line.trim())
            : esc(line.trim().replace(/^[-•]\s+/, ''))) +
          '</li>',
      )
      .join('') +
    '</ul>';
  const blocks = q.standard?.sections ?? [];
  const policyTitles = [
    'Booking & Payment',
    'Additional Charges',
    'Cancellation & Rescheduling',
    'Photo & Video Delivery',
    'Raw Data & Backup',
    'Final Approval & Revisions',
  ];
  const groups = new Map<
    string,
    NonNullable<IssuedContent['standard']>['rates']
  >();
  for (const rate of q.standard?.rates ?? []) {
    const values = groups.get(rate.category) ?? [];
    values.push(rate);
    groups.set(rate.category, values);
  }
  const deliverables = q.outputs
    .map((output) => {
      const spec = Object.fromEntries(
        output.specifications.map(({ label, value }) => [label, value]),
      );
      const shortResolution = /^(?:\d+k|(?:full )?hd|\d+p)$/i.test(
        spec.resolution ?? '',
      );
      const resolution =
        shortResolution &&
        spec.resolution &&
        !output.name.toLowerCase().includes(spec.resolution.toLowerCase())
          ? spec.resolution + ' '
          : '';
      const format = [
        !shortResolution && spec.resolution,
        spec.dimensions,
        spec.pages && spec.pages + ' pages',
        spec.copies && spec.copies + ' copies',
        spec.duration,
        spec['editing style'] && spec['editing style'] + ' editing',
        spec['aspect ratio'] === '9:16'
          ? 'vertical format'
          : spec['aspect ratio'],
      ]
        .filter(Boolean)
        .join(', ');
      const scope =
        output.scope === 'All booked functions'
          ? 'Covers all agreed functions'
          : output.scope === 'Combined coverage'
            ? 'Combined coverage'
            : output.scope && 'Coverage: ' + output.scope;
      const delivery = [output.deliveryMethod, output.deadline]
        .filter(Boolean)
        .join(' · ');
      const conditions = [
        output.dependencies,
        output.galleryAccessDays &&
          'Gallery access for ' +
            output.galleryAccessDays +
            ' days after delivery.',
        output.retentionDays &&
          'Studio retains files for ' +
            output.retentionDays +
            ' days after delivery.',
      ]
        .filter(Boolean)
        .join(' ');
      return `<li><strong>${esc(resolution + output.name)}</strong> · ${esc(output.quantity + ' ' + output.unit)}
        ${[output.description, format, scope, delivery, conditions]
          .filter(Boolean)
          .map((detail) => '<span class="detail">' + esc(detail!) + '</span>')
          .join('')}</li>`;
    })
    .join('');
  const addOns = q.pricing.lines.filter(
    (line) => line.treatment === 'optional',
  );
  const pricing = q.pricing.lines.filter(
    (line) => line.treatment !== 'optional',
  );
  const taxDisclosure = q.taxStatement
    ? '<p class="detail">' + esc(q.taxStatement) + '</p>'
    : '';
  const total = row(
    revisedPdf ? 'Total Payable' : 'Total payable',
    money(q.pricing.totalPaise),
  );
  return `<article class="proposal simple${revisedPdf ? ' separated-pricing' : ''}">
    ${opening}
    <section><h2>Included deliverables</h2><ul class="clean-list deliverables">${deliverables}</ul></section>
    <section><h2>Pricing summary</h2><div class="rows">
      ${row(revisedPdf ? 'Package price' : 'Coverage package', money(q.pricing.basePaise))}
      ${pricing.map((l) => row(l.name, l.treatment === 'included' ? 'Included' : money(l.quotedPaise), [l.scope, l.description, l.details, l.duration].filter(Boolean).join(' · '), l.treatment === 'included' ? '' : l.quantity + ' × ' + money(l.unitPaise) + ' / ' + l.unit)).join('')}
      ${q.pricing.discountPaise ? row('Discount', '−' + money(q.pricing.discountPaise)) : ''}
      ${q.pricing.taxPaise ? row('Applicable tax', money(q.pricing.taxPaise)) : ''}
      ${revisedPdf ? '<div class="pricing-close">' + taxDisclosure : ''}
      <div class="price-total">${total}</div>
      ${revisedPdf ? '</div>' : ''}</div>
      ${revisedPdf ? '' : taxDisclosure}
    </section>
    ${
      revisedPdf || q.templateVersion === 'shree-editorial-9'
        ? ''
        : `<section><h2>Payment schedule</h2><div class="rows">
      ${q.milestones.map((m) => row(m.name, money(m.amountPaise), m.due)).join('')}
    </div></section>`
    }
    <section class="rate-card"><h2>Additional Services &amp; ${revisedPdf ? 'Charges' : 'Enhancements'}</h2><p>${esc(q.standard?.notice ?? '')}</p>
      ${
        addOns.length
          ? '<h3>Offers for your event</h3>' +
            addOns
              .map(
                (l) => `<div class="offer">${l.photo ? photo(l.photo) : ''}
        <div><strong>${esc(l.name)}</strong><small class="detail">${esc([l.scope, l.description, l.details, l.duration].filter(Boolean).join(' · '))}</small></div>
        <b>${esc(l.onRequest ? 'Price on request' : money(l.quotedPaise))}<small>${esc(l.quantity + ' × ' + l.unit)}</small></b></div>`,
              )
              .join('') +
            '<h3>Standard rate card</h3>'
          : ''
      }
      ${Array.from(groups, ([category, rates]) => '<h3>' + esc(category) + '</h3><div class="rows">' + rates.map((r) => row(r.name, r.price === null ? 'Price on request' : money(r.price), r.details, r.price !== null && r.unit ? 'per ' + r.unit : '')).join('') + '</div>').join('')}
    </section>
    <section class="policy"><h2>Terms &amp; Conditions</h2>
      ${policyTitles
        .map((title, index) => {
          const paragraphs =
            index === 4
              ? [blocks[4]?.text, blocks[5]?.text]
              : [blocks[index === 5 ? 6 : index]?.text];
          return (
            '<h3>' +
            (index + 1) +
            '. ' +
            esc(title) +
            '</h3>' +
            list(paragraphs.filter(Boolean).join('\n')) +
            (index === 0 && q.templateVersion === 'shree-editorial-9'
              ? '<p>Payment milestones for this quotation</p><ul class="clean-list">' +
                q.milestones.map((milestone) =>
                  '<li><strong>' + esc(milestone.name) + '</strong> · ' +
                  esc(milestone.basis + ' · ' + milestone.due + ' · ' + money(milestone.amountPaise)) +
                  '</li>',
                ).join('') + '</ul>'
              : '')
          );
        })
        .join('')}
      ${q.terms.length ? '<h3>Conditions for your event</h3>' + q.terms.map((t) => '<h3>' + esc(t.topic === 'Custom' ? 'Event arrangements' : t.topic) + '</h3>' + list(t.text)).join('') : ''}
      ${q.disclosure || q.exclusions ? '<h3>Notes &amp; exclusions</h3>' + list([q.disclosure, q.exclusions].filter(Boolean).join('\n')) : ''}
    </section>
    ${q.proposal?.sections.map((block) => '<section><h2>' + esc(block.heading) + '</h2><p class="notes">' + (formatted ? formattedText(block.text) : esc(block.text)) + '</p></section>').join('') ?? ''}
    ${q.proposal?.photos.length ? '<section><h2>Selected work</h2><div class="portfolio">' + q.proposal.photos.map(photo).join('') + '</div></section>' : ''}
    <section><h2>About Shree Capture</h2><p class="notes">${formatted ? formattedText(blocks[7]?.text ?? '') : esc(blocks[7]?.text ?? '')}</p></section>
    <footer class="closing"><h2>Thank you</h2><p class="notes">${formatted ? formattedText(blocks[8]?.text ?? '') : esc(blocks[8]?.text ?? '')}</p>
      <p class="signature">Best Regards,<br><strong>Team Shree Capture</strong></p>
      <div class="contacts">${contacts.map(([href, text]) => `<a href="${esc(href)}">${esc(text)}</a>`).join('')}</div>
      <p class="detail">Review and respond using the private quotation link from the studio.</p>
    </footer>
  </article>`;
}

export const quotationCss = `
:root{--ink:#201d1a;--warm:#faf7f0;--paper:#fffdfa;--gold:#94703b;--rule:#ded5c4;--muted:#61594d;color:var(--ink);background:var(--warm);font-family:Studio,Gujarati,Arial,sans-serif;line-height:1.5}
*{box-sizing:border-box}body{margin:0}a{color:#68491d;text-underline-offset:.2em}strong{font-weight:700}p,ul{margin:.25em 0 .6em}ul{padding-inline-start:1.25em;overflow-wrap:anywhere}
.proposal{max-width:58rem;margin:1.75rem auto;background:var(--paper);border:1px solid var(--rule);padding:clamp(1rem,4vw,3rem);overflow-wrap:anywhere}
.masthead,.intro{display:flex;justify-content:space-between;gap:1rem;align-items:center}.masthead{border-bottom:1px solid var(--gold);padding-bottom:1rem}.wordmark{width:11.5rem;max-width:100%;height:auto;display:block}.wordmark-text{font:1.6rem Editorial,Georgia,serif}.reference{text-align:right;font-size:.88em}.reference span,.reference strong{display:block}.reference span,.label{font-size:.78em;font-weight:700;color:#68491d;letter-spacing:.1em;text-transform:uppercase}
.intro{padding:1.5rem 0;border-bottom:1px solid var(--rule);align-items:end}h1,h2{font-family:Editorial,Gujarati,Georgia,serif;font-weight:600;line-height:1.1;margin:0;color:#262018}h1{font-size:clamp(2rem,5vw,3.6rem);margin:.13em 0}.dates{color:var(--muted);font-size:.83em}.investment{padding:.9rem 1.2rem;border-top:2px solid var(--gold);background:#f1ebdf;min-width:max-content}.investment strong{display:block;font:1.75rem Editorial,Gujarati,Georgia,serif;margin-top:.15em}
section,footer{margin-top:1.5rem}h2{font-size:1.75rem;margin:0 0 .55rem}h3{font-size:1em;margin:.65rem 0 .2rem}table{border-collapse:collapse;width:100%;table-layout:fixed;font-size:.88em}thead{display:table-header-group}th,td{padding:.55rem .65rem;text-align:left;vertical-align:top;border-bottom:1px solid var(--rule);white-space:pre-line;overflow-wrap:anywhere}th{color:#514127;background:#f1ebdf;font-size:.82em;letter-spacing:.035em}td:first-child{font-weight:600}th:last-child,td:last-child{width:29%}
.event{border-top:1px solid var(--rule);padding:.35rem 0;font-size:.9em}.event h3{color:#68491d}.event p{margin:.1em 0}.event ul{margin:.2em 0}.total{display:flex;align-items:baseline;justify-content:space-between;border-bottom:1px solid var(--gold);padding:.55rem;color:#392c1d}.total strong{font-size:1.18em}.long{white-space:pre-line;orphans:2;widows:2}.contacts{display:flex;flex-wrap:wrap;gap:.4rem 1rem;font-size:.85em}footer{padding-top:.7rem;border-top:1px solid var(--gold)}footer p{font-size:.85em}
@media (max-width:560px){.proposal{margin:.65rem;border-left:0;border-right:0;padding:1rem}.intro{align-items:start;flex-direction:column}.investment{width:100%}.reference{font-size:.75em}.wordmark{width:8rem}table{font-size:.79em}th,td{padding:.38rem .3rem}.masthead{gap:.6rem}}
.money :is(td,th):last-child{text-align:right;font-variant-numeric:tabular-nums;width:24%}.money td:last-child{font-weight:bold}.scope :is(td,th):first-child{width:26%}.scope :is(td,th):last-child{width:34%}.upgrade{color:#765324;padding:.45em .75em;background:#f7f1e6;border-left:2px solid #94703b}.event{break-inside:avoid;border-left:2px solid #baa276;padding:.42em 1em;margin:.5em 0;background:#fcfaf6;border-top:none}.event h3{margin:0;font-size:1.14em}.event ul{list-style:none;padding:0;color:#594935}.total{background:#faf6ee}.total strong{font-variant-numeric:tabular-nums}.scope tbody tr:nth-child(even){background:#fcfaf6}footer{break-inside:avoid}
.offer{display:flex;align-items:center;gap:1em;border-top:1px solid var(--rule);padding:.65em 0;break-inside:avoid;font-size:.9em}.offer div{flex:1;min-width:0}.offer b{text-align:right;max-width:35%}.offer small{display:block;font-weight:400;color:var(--muted)}.offer :is(img,canvas),figure img{width:15%;max-height:28mm;object-fit:contain}.portfolio{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.portfolio>*{width:100%;height:55mm;object-fit:contain;break-inside:avoid}.proposal footer{break-inside:avoid}.proposal td,.long{white-space:pre-line}.quote-mark{display:none}
.rate-card h3,.policies h3{color:#68491d}.rate-card th:last-child,.rate-card td:last-child{text-align:right}.rate-card td{vertical-align:top}.policies p{margin:.16em 0 .5em}.rate-card .upgrade{break-after:avoid}
.simple .event{border-left:none;border-bottom:1px solid var(--rule);background:none;padding:.35em 0}.simple .event h3{font-family:inherit;font-size:1em}.simple .event ul{margin:0}.simple .event p{margin:.1em 0}
.simple .clean-list{padding-left:1.2em;margin:.2rem 0}.simple .clean-list li{margin:.32em 0;overflow-wrap:anywhere}.simple .deliverables li{break-inside:avoid}.simple .detail{color:var(--muted);display:block}.simple .rows{margin:.15em 0}.simple .row{display:flex;align-items:baseline;gap:.7rem;justify-content:space-between;border-bottom:1px solid var(--rule);padding:.24em 0;break-inside:avoid}.simple .row>div{min-width:0;overflow-wrap:anywhere}.simple .row strong{flex:none;text-align:right;font-variant-numeric:tabular-nums}.simple .row strong small{display:block;font-weight:400}.simple .price-total{color:#68491d;font-weight:bold}.simple .rate-card h3,.simple .policy h3{font-family:inherit;font-size:.98em;font-weight:700;margin:.6em 0 .12em;break-after:avoid}.simple .rate-card p{margin:.2em 0 .6em}.simple .offer img,.simple .offer canvas{width:3.5rem}.simple .signature{margin:.6em 0}.simple .contacts a{overflow-wrap:anywhere;max-width:100%}.simple .notes{white-space:pre-line;overflow-wrap:anywhere}.simple .investment{display:none}.simple .dates{margin-top:.45em}.simple .closing{break-inside:avoid}.simple .closing .contacts{margin-top:.5em}
.separated-pricing .pricing-close{break-inside:avoid}
.separated-pricing .price-total .row{margin-top:.55rem;padding:.75rem .85rem;background:#f6efdf;border:0;border-block:1px solid var(--gold);font-size:1.12em}
.separated-pricing .price-total strong{font-size:1.4em;color:#322618}
@media screen{.separated-pricing .rate-card{margin-top:1.75rem;padding-top:1.25rem;border-top:1px solid var(--rule)}}
@page{size:A4;margin:13mm 15mm 15mm;@bottom-left{content:"SHREE CAPTURE";font:8pt Georgia;color:#77644a}@bottom-right{content:"Page " counter(page) " of " counter(pages);font:8pt Arial;color:#77644a}}
@media print{
 .rate-card.concise{break-inside:avoid}.rate-card td,.detailed .rate-card td{padding:.32rem .45rem}.policies,.rate-card{font-size:.94em}.policies h3{margin-top:.6em}.quote-mark{display:block;position:fixed;width:58%;top:45%;left:21%;opacity:.055;pointer-events:none;z-index:2}
 :root{background:#fff;color:#201d1a;font-size:10pt;print-color-adjust:exact;-webkit-print-color-adjust:exact}
 .proposal{margin:0;padding:0;border:none;max-width:none;background:#fff}
 .simple.separated-pricing .rate-card{break-before:page;margin-top:0}
 .separated-pricing .rate-card .row{padding-block:.10em}
 .separated-pricing .rate-card .offer{padding-block:.5em}
 .simple.separated-pricing .policy{line-height:1.42}
 .simple.separated-pricing .policy li{margin-block:.24em}
 .proposal.simple{font-size:10.5pt}.simple section{margin-top:.8rem}.simple h2{font-size:17pt}.simple .policy li{orphans:2;widows:2}
 .masthead{padding-bottom:.65rem}.wordmark{width:10rem}.intro{margin-top:.2rem;padding:.8rem 0}.intro h1{font-size:29pt}.compact .intro h1{font-size:24pt}
 section,footer{margin-top:.85rem}h2{font-size:17pt;margin-bottom:.35rem}h3{margin:.45rem 0 .15rem}h2,h3,.masthead,.total{break-after:avoid}
 .intro,.investment,.total,.contacts,.keep-price{break-inside:avoid}th,td{padding:.35rem .45rem}tr{break-inside:avoid}p{orphans:2;widows:2}
 .detailed section{margin-top:1.15rem}.detailed td{padding:.5rem}.total{padding-right:.45rem}.compact td{padding-block:.26rem}.compact .event{font-size:.88em}.compact section,.compact footer{margin-top:.46rem}.compact h2{font-size:15pt;margin-bottom:.2rem}.compact h3{margin-top:.25rem}.compact .intro{padding:.45rem 0}.compact p{margin:.2em 0}
}`;

export function documentHtml(
  content: IssuedContent,
  logo: string,
  css = quotationCss,
) {
  return (
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' +
    esc(content.number + ' · Revision ' + content.revision) +
    '</title><style>' +
    css +
    '@page{@top-left{content:"SHREE CAPTURE   /   PROPOSAL";font:8pt Georgia;color:#77644a}}@page:first{@top-left{content:none}}@page{@bottom-center{content:"' +
    content.number.replace(/[^a-zA-Z0-9-]/g, '') +
    ' · Revision ' +
    content.revision +
    '";font:8pt Arial;color:#77644a}}' +
    '</style><body>' +
    '<img class="quote-mark" alt="" src="' +
    esc(content.studio.logo ?? logo) +
    '">' +
    quotationBody(content, content.studio.logo ?? logo) +
    '</body></html>'
  );
}

export const portalCss =
  quotationCss +
  `
.portal-header{padding:1rem max(1rem,calc((100vw - 58rem)/2));border-bottom:1px solid var(--rule);background:var(--paper);display:flex;align-items:center;justify-content:space-between;gap:1rem}
.portal-header img{width:9rem;height:auto}.portal-header span{font-family:Editorial,Georgia,serif;font-size:1.05rem;color:#68491d}
.portal-status,.decision{max-width:58rem;margin:1rem auto;padding:1.1rem;background:var(--paper);border:1px solid var(--rule)}.portal-status:empty{display:none}
.decision h2{margin-bottom:.2rem}.actions{display:flex;gap:.6rem;flex-wrap:wrap;margin:.75rem 0}.button{background:#291f17;color:#fffdf5;border:1px solid #291f17;border-radius:3px;padding:.62rem .85rem;font:inherit;cursor:pointer}.button.secondary{background:transparent;color:#382b1b;border-color:var(--gold)}
.decision label{display:block;margin:.65rem 0}.decision textarea,.decision input:not([type=checkbox]){display:block;width:100%;max-width:32rem;padding:.55rem;border:1px solid #a49b8a;background:#fffefa;font:inherit;margin-top:.25rem}.decision input[type=checkbox]{margin-right:.4rem}
[hidden]{display:none!important}button:disabled{opacity:.55;cursor:wait}.portal-nav{display:flex;flex-wrap:wrap;gap:.65rem;margin-block-start:.65rem}.portal-nav a{display:inline-flex;align-items:center;min-height:44px}.decision .button{min-height:44px}.decision h2:focus{outline:none}a:focus-visible,button:focus-visible,input:focus-visible,textarea:focus-visible{outline:2px solid #94703b;outline-offset:3px}
@media(max-width:60rem){.portal-status,.decision{margin:.75rem}}
`;

export const portalHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>Private quotation · Shree Capture</title><link rel="stylesheet" href="/quotation/style.css"><script src="/quotation/client.js" defer></script></head>
<body><header class="portal-header"><img src="/quotation/logo.png" alt="Shree Capture"><span>Client quotation</span></header>
<main>
<div class="portal-status">
  <p id="status" role="status">Loading your quotation…</p>
  <nav class="portal-nav" aria-label="Quotation navigation" hidden id="portal-nav">
    <a href="#content" id="review-link">Review quotation</a>
    <a href="#controls" id="decision-link">Quotation actions</a>
  </nav>
  <button type="button" class="button secondary" id="retry-view" hidden>Retry loading quotation</button>
</div>
<div id="content" tabindex="-1"></div>
<section class="decision" tabindex="-1" id="controls" hidden aria-label="Quotation actions">
  <div class="actions"><button class="button secondary" id="download">Download archived PDF</button>
  <button class="button" id="accept">Accept quotation</button>
  <button class="button secondary" id="revision">Request revision</button>
  <button class="button secondary" id="decline">Decline quotation</button></div>
  <form id="acceptance" hidden><h2>Verify and accept</h2>
    <p>Acceptance records your agreement. The studio confirms your booking separately.</p>
    <p>Ask the studio if you no longer have access to your agreed verification channel.</p>
    <label><input id="ack" type="checkbox" required> <span id="consent"></span></label>
    <button type="button" class="button secondary" id="verify">Send verification code</button>
    <label>Verification code<input id="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label>
    <button class="button" type="submit">Confirm acceptance</button>
  </form>
  <p id="action-status" role="status" tabindex="-1"></p>
  <form id="feedback" hidden><h2 id="feedback-title">Request revision</h2>
    <label>Message<textarea id="message" rows="4" maxlength="1200"></textarea></label>
    <button class="button" type="submit" id="send">Send request</button>
  </form>
</section>
</main></body></html>`;

export const portalScript = `
'use strict';
(() => {
 const by = id => document.getElementById(id);
 const key = location.hash.slice(1);
 history.replaceState(null, '', '/quotation');
 // Opening a second private revision in this tab otherwise only updates the fragment.
 window.addEventListener('hashchange', () => {
   if (/^#[a-zA-Z0-9_-]{43}$/.test(location.hash)) location.reload();
 });
 const status = by('status');
 const actionStatus = by('action-status');
 const retryView = by('retry-view');
 let acting = false;
 let offer;
 let challenge;
 let decision;
 const messages = {
   issued: 'Review the scope, price and payment schedule before deciding.', accepted: 'Quotation accepted. The studio will confirm the booking separately.',
   'revision-requested': 'Revision requested. The studio will review your message.',
   declined: 'Quotation declined.', expired: 'This quotation has expired.',
   revoked: 'Access to this quotation has been revoked.', superseded: 'This quotation has been replaced.',
   pending: 'The authoritative quotation PDF is being prepared.',
   unavailable: 'This quotation is temporarily unavailable. Please try again or contact the studio.'
 };
 const bookingMessages = {
   confirmed: 'Quotation accepted. Your booking is confirmed.',
   cancelled: 'This booking was cancelled. Contact the studio with any questions.',
   completed: 'Your booking is marked complete. Contact the studio for delivery updates.'
 };
 async function request(action, body, download) {
   const response = await fetch('/api/quotation/' + action, {
     method: 'POST', credentials: 'omit', cache: 'no-store',
     headers: {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key},
     signal: AbortSignal.timeout(20000), body: JSON.stringify(body || {})
   });
   if (download && response.ok) return response.blob();
   const data = await response.json();
   if (!response.ok) throw Error(data.message || messages.unavailable);
   return data;
 }
 async function load() {
   if (!/^[A-Za-z0-9_-]{43}$/.test(key)) { status.textContent = 'This quotation link is invalid. Open the original link from the studio.'; return; }
   retryView.disabled = true;
   try {
     offer = await request('view');
     retryView.hidden = true;
     status.textContent = bookingMessages[offer.bookingStatus] ?? messages[offer.state] ?? messages.unavailable;
     by('content').innerHTML = offer.html || '';
     for(const canvas of by('content').querySelectorAll('canvas[data-photo]')){
       Promise.resolve().then(()=>{const bytes=Uint8Array.from(atob(canvas.dataset.photo.split(',')[1]),c=>c.charCodeAt(0));
       return createImageBitmap(new Blob([bytes],{type:canvas.dataset.photo.startsWith('data:image/png;')?'image/png':'image/jpeg'}))}).then(bitmap=>{
         canvas.width=bitmap.width;canvas.height=bitmap.height;
         canvas.getContext('2d').drawImage(bitmap,0,0);bitmap.close();
       }).catch(()=>canvas.replaceWith(canvas.getAttribute('aria-label')));
     }
     by('controls').hidden = !offer.download;
     by('portal-nav').hidden = !offer.content;
     by('decision-link').hidden = !offer.download;
     by('decision-link').textContent = offer.decide ? 'Quotation actions' : 'Download option';
     for (const action of ['accept','revision','decline']) by(action).hidden = !offer.decide;
     by('accept').hidden = !offer.canAccept;
     if (!offer.canAccept) by('acceptance').hidden = true;
     if (!offer.decide) by('feedback').hidden = true;
     if (offer.decide && !offer.canAccept) status.textContent = 'Contact the studio to arrange verified acceptance.';
     by('consent').textContent = offer.content?.acknowledgement || '';
     if (offer.content) document.title = offer.content.number + ' · Shree Capture';
   } catch (error) {
     status.textContent = readable(error);
     retryView.hidden = false;
     by('controls').hidden = true;
     by('decision-link').hidden = true;
   } finally { retryView.disabled = false; }
 }
 function readable(error) {
   return error instanceof TypeError || error.name === 'TimeoutError'
     ? 'Could not reach the studio. Check your connection and try again.'
     : error.message;
 }
 retryView.onclick = () => { void load(); };
 for (const [link, target] of [['review-link','content'], ['decision-link','controls']])
   by(link).onclick = event => { event.preventDefault(); by(target).focus(); };
 const actionButtons = by('controls').querySelectorAll('button');
 function action(message, work) {
   return async event => {
     event.preventDefault(); if (acting) return;
     acting = true;
     for (const button of actionButtons) button.disabled = true;
     actionStatus.textContent = message;
     try {
       await work();
       if (actionStatus.textContent === message) actionStatus.textContent = '';
     } catch (error) {
       actionStatus.textContent = readable(error);
       if (!by('controls').hidden) actionStatus.focus();
     } finally {
       acting = false;
       for (const button of actionButtons) button.disabled = false;
       if (challenge && !by('acceptance').hidden && actionStatus.textContent.startsWith('Verification code sent'))
         by('code').focus();
     }
   };
 }
 by('download').onclick = action('Preparing your archived PDF…', async () => {
   const bytes = await request('pdf', {}, true);
   const url = URL.createObjectURL(bytes);
   const link = document.createElement('a');
   link.href = url; link.download = offer.filename;
   link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
 });
 by('accept').onclick = () => { actionStatus.textContent = ''; by('feedback').hidden = true; by('acceptance').hidden = false; by('ack').focus(); };
 by('verify').onclick = action('Requesting a verification code…', async () => {
   const result = await request('challenge'); challenge = result.challenge;acceptanceKey=undefined;by('code').value='';
   actionStatus.textContent = 'Verification code sent through the agreed channel.';
 });
 let acceptanceKey;
 by('acceptance').onsubmit = action('Confirming acceptance…', async () => {
   if (!challenge) throw Error('Request a verification code first.');
   acceptanceKey ||= crypto.randomUUID();
   await request('accept', {requestId:acceptanceKey, challenge, code:by('code').value, checksum:offer.checksum, acknowledge:by('ack').checked});
   await load();
   if (retryView.hidden) { actionStatus.textContent = ''; status.tabIndex = -1; status.focus(); }
   else retryView.focus();
 });
 let feedbackKey;
 for (const kind of ['revision','decline']) by(kind).onclick = () => {
   decision = kind; actionStatus.textContent = '';
   by('acceptance').hidden = true; by('feedback').hidden = false;
   by('feedback-title').textContent = kind === 'revision' ? 'Request revision' : 'Decline quotation';
   by('message').required = kind === 'revision'; by('message').focus();
 };
 by('feedback').onsubmit = action('Sending your decision…', async () => {
   const message = by('message').value;
   const fingerprint = JSON.stringify([decision, message]);
   if (feedbackKey?.fingerprint !== fingerprint)
     feedbackKey = {fingerprint, key:crypto.randomUUID()};
   await request(decision, {requestId:feedbackKey.key, message});
   await load();
   if (retryView.hidden) { actionStatus.textContent = ''; status.tabIndex = -1; status.focus(); }
   else retryView.focus();
 });
 void load();
})();`;

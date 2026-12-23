import { sampleDefaults } from './estimateDefaultsFixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fixture, draft, event } from './crewFixture.js';
import { crewRoles } from '../server/crew.js';

const {
  STUDIO_TEST_ROOT: root,
  STUDIO_TEST_CHROME: chrome,
  STUDIO_TEST_ARTIFACTS: output,
} = process.env;
test(
  'Studio browser: old PDF, revision, crew controls, earlier acceptance and filling an event vacancy',
  {
    skip: !root || !chrome || !process.env.IAM_TEST_MONGODB_URI,
  },
  async (t) => {
    const studio = resolve(root!);
    const { chromium } = await import(
      join(studio, 'node_modules/playwright-core/index.mjs')
    );
    const { origin, send, password, current, c } = await fixture(
      t,
      join(studio, 'dist'),
    );
    const id = await send({
      ...draft,
      version: {
        ...draft.version,
        events: [
          { ...event, start: '', end: '' },
          {
            ...event,
            name: 'Wedding',
            venue: 'Lotus Palace',
            date: '2027-01-17',
            coverage: ['Photography', 'Video', 'Drone'],
          },
        ],
      },
    });
    await sampleDefaults(c);
    const legacy = await send({ type: 'quote.issue', id, version: 1 });
    const browser = await chromium.launch({ executablePath: chrome });
    t.after(() => browser.close());
    const desktop = { width: 1480, height: 960 };
    const page = await browser.newPage({
      viewport: desktop,
      colorScheme: 'dark',
      timezoneId: 'Asia/Kolkata',
    });
    page.setDefaultTimeout(6000);
    const errors: string[] = [];
    const broadReads: string[] = [];
    page.on('request', (request: { url: () => string }) => {
      if (new URL(request.url()).pathname === '/api/workspace/records') {
        const path = new URL(page.url()).pathname;
        if (/^\/(estimates|enquiries|clients|bookings|documents)(\/|$)/.test(path))
          broadReads.push(path);
      }
    });
    page.on('pageerror', (error: Error) => errors.push(error.message));
    await page.route(
      '**/*',
      (route: {
        request: () => { url: () => string };
        continue: () => void;
        abort: () => void;
      }) =>
        route
          .request()
          .url()
          .startsWith(origin + '/')
          ? route.continue()
          : route.abort(),
    );
    await page.addInitScript(() =>
      localStorage.setItem('studio-appearance', 'dark'),
    );
    const button = (name: string | RegExp) =>
      page.getByRole('button', { name, exact: typeof name === 'string' });
    const label = (name: string) => page.getByLabel(name, { exact: true });
    const addRole = async (name: string) => {
      await label('Add crew role').click();
      await page.getByRole('option', { name, exact: true }).click();
    };
    const capture = async (name: string) => {
      await page.evaluate(() => document.fonts.ready);
      if (output)
        await page.screenshot({
          path: join(output, name + '.png'),
          animations: 'disabled',
        });
    };
    const print = async (name: string) => {
      await page.locator('.document-paper').waitFor();
      await page.evaluate(() => document.fonts.ready);
      const pdf = await page.pdf({
        preferCSSPageSize: true,
        printBackground: true,
        ...(output && { path: join(output, name + '.pdf') }),
      });
      assert.ok(pdf.length > 10000);
      return page.locator('.document-paper').innerText();
    };
    const details = origin + '/estimates/' + id;
    try {
      await page.goto(origin + '/documents/' + legacy);
      await page.locator('input[name=email]').fill('owner@example.test');
      await page.locator('input[name=password]').fill(password);
      await button('Sign in').click();
      await page.locator('input[name=password]').waitFor({ state: 'detached' });
      await page.goto(origin + '/documents/' + legacy);
      const old = await print('before');
      assert.doesNotMatch(old, /Crew required/);
      await page.goto(origin + '/estimates/new');
      const next = () => button('Continue').click();
      await label('Client name').fill('Optional crew');
      await next();
      await button('Edit Event').click();
      await label('Event name').fill('Reception');
      await label('Date').click();
      await button('Today').click();
      await button('Done').click();
      await button('Add Event').click();
      await label('Event name').fill('Event to remove');
      await label('Date').click();
      await button('Today').click();
      await addRole('Drone Operator');
      await button('Done').click();
      await page.locator('article').filter({ hasText: 'Event to remove' })
        .getByRole('button', { name: 'Remove', exact: true }).click();
      assert.equal(await page.locator('article.estimate-event').count(), 1);
      await next();
      await next();
      await page.getByLabel(/Combined package price/).fill('1000');
      await next();
      await button('Save Estimate').click();
      await page.getByRole('link', { name: 'Create Revision' }).waitFor();
      assert.equal(
        (await current()).data.quotes.at(-1)?.versions[0].events[0]
          .crewRequirements?.length,
        0,
      );
      const savedDate = (await current()).data.quotes.at(-1)!.versions[0]
        .events[0].date;
      const calendarId = await send({
        type: 'shoot.create',
        clientId: (await current()).data.quotes.at(-1)!.clientId,
        event: {
          name: 'Date-only calendar shoot',
          date: savedDate,
          venue: '',
          coverage: ['Photography'],
        },
      });
      await page.goto(origin + '/calendar');
      const calendarEntry = page
        .locator('a[href="/calendar/' + calendarId + '"]')
        .filter({ visible: true, hasText: 'Date-only calendar shoot' });
      await calendarEntry.waitFor();
      assert.doesNotMatch(
        await calendarEntry.innerText(),
        /\d{1,2}:\d{2}|All day/i,
      );
      await calendarEntry.click();
      await button('Reschedule').click();
      await page.getByLabel('Venue', { exact: true }).fill('New venue');
      await button('Save Schedule').click();
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
      const updatedShoot = (await current()).data.shoots.find(
        (shoot) => shoot.id === calendarId,
      );
      assert.equal(updatedShoot?.venue, 'New venue');
      assert.equal(updatedShoot?.date, savedDate);
      assert.equal(updatedShoot?.start, '');
      assert.equal(updatedShoot?.end, '');
      await page.goto(details + '/edit');
      await next();
      await button('Edit Event').first().click();
      const first = page.locator('.event-crew').first();
      await first.waitFor();
      assert.match(await first.innerText(), /No matching crew/);
      const candid = label('Event 1 Candid Photographer quantity');
      await addRole('Candid Photographer');
      assert.equal(await candid.inputValue(), '1');
      for (const text of ['-2', '1.5', '100', '']) {
        await candid.fill(text);
        assert.equal(
          await candid.evaluate((el: HTMLInputElement) => el.validity.valid),
          false,
        );
      }
      await candid.fill('1');
      await button('Increase Event 1 Candid Photographer').click();
      assert.equal(await candid.inputValue(), '2');
      await addRole('Cinematographer');
      assert.doesNotMatch(await first.innerText(), /No matching crew/);
      const add = first.getByRole('button', { name: /Add Custom/ });
      await add.click();
      await label('Event 1 custom role 1 name').fill('Lighting Assistant');
      await add.click();
      await label('Event 1 custom role 2 name').fill('lighting   assistant');
      assert.match(await first.innerText(), /already exists/);
      await label('Event 1 custom role 2 name').fill('Sound Recordist');
      await label('Event 1 custom role 2 quantity').fill('99');
      await label('Event 1 custom role 1 quantity').fill('99');
      await candid.fill('99');
      await page.locator('#crew-limit').waitFor();
      await candid.fill('2');
      await label('Event 1 custom role 2 quantity').fill('1');
      await label('Event 1 custom role 1 quantity').fill('1');
      assert.match(await page.locator('.builder-footer').innerText(), /35,000/);
      assert.match(await first.innerText(), /5 required/);
      await first.getByRole('heading').click();
      await first.evaluate((el: HTMLElement) =>
        el.scrollIntoView({ block: 'center' }),
      );
      await capture('estimate-desktop');
      await page.setViewportSize({ width: 390, height: 844 });
      await first.evaluate((el: HTMLElement) =>
        el.scrollIntoView({ block: 'center' }),
      );
      await capture('estimate-mobile');
      for (const width of [390, 360]) {
        await page.setViewportSize({ width, height: 844 });
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth),
          width,
        );
      }
      await button('Decrease Event 1 Candid Photographer').click();
      assert.equal(await candid.inputValue(), '1');
      await button('Increase Event 1 Candid Photographer').click();
      await page.setViewportSize(desktop);
      const save = async (change: string) => {
        await button('Done').click();
        await next();
        await next();
        await page.getByLabel(/What changed/).fill(change);
        await next();
        await button('Save Revision').click();
        await page.waitForURL(details);
      };
      await button('Done').click();
      await button('Edit Event').nth(1).click();
      for (const name of Object.values(crewRoles))
        await addRole(name);
      await save('Crew requirements for both events');
      await page.evaluate(() => window.scrollTo(0, 0));
      await capture('version-history');
      await button('Issue Estimate').click();
      const pdfText = await print('estimate');
      assert.match(pdfText, /Candid Photographer\s*×\s*2/);
      for (const name of [
        ...Object.values(crewRoles),
        'Lighting Assistant',
        'Sound Recordist',
      ])
        assert.ok(pdfText.includes(name), name);
      assert.doesNotMatch(
        pdfText,
        /Anaya Shah|Vacant|Unassigned|Ravi Patel|memberId|team pay/i,
      );
      await page.goto(details + '/edit');
      await next();
      await button('Edit Event').first().click();
      await candid.fill('4');
      await save('Two more photographers');
      await page
        .getByText('13 crew slots across events', { exact: true })
        .waitFor();
      await button(/^V2/).click();
      await page
        .getByText('11 crew slots across events', { exact: true })
        .waitFor();
      assert.equal(await c.workAssignments.countDocuments(), 0);
      await button('Record Client Acceptance').click();
      await page
        .getByRole('checkbox', { name: /I confirmed that the client/ })
        .check();
      await page
        .getByRole('dialog', { name: 'Record Client Acceptance' })
        .getByRole('button', { name: 'Record Client Acceptance' })
        .click();
      await button('Confirm Booking').click();
      await page.getByRole('dialog', { name: 'Confirm Booking' })
        .getByRole('button', { name: 'Confirm Booking' }).click();
      await page.waitForURL('**/bookings/*');
      const booking = page.url();
      await page.getByText(/11 required · 0 assigned · 11 vacant/).waitFor();
      const accepted = (await current()).data.bookings[0];
      assert.equal(accepted.version, 2);
      assert.equal(accepted.events[0].start, '');
      assert.equal(accepted.events[0].end, '');
      assert.equal(
        await c.workAssignments.countDocuments({
          'intervals.eventId': accepted.events[0].id,
          'intervals.allDay': true,
        }),
        5,
      );
      await page.goto(origin + '/documents/' + accepted.orderId);
      assert.match(await print('date-only-order'), /16 Jan 2027/);
      assert.doesNotMatch(
        await page
          .locator('.document-event')
          .filter({ hasText: 'Sagai' })
          .innerText(),
        /00:00|24:00/,
      );
      await page.goto(booking);
      await page.getByText(/11 required · 0 assigned · 11 vacant/).waitFor();
      assert.equal(await c.workAssignments.countDocuments(), 11);
      await page.getByText('View vacancies', { exact: true }).first().click();
      const links = page.locator('a.work-row');
      await links.first().waitFor();
      assert.equal(await links.count(), 5);
      await links
        .first()
        .evaluate((el: HTMLElement) => el.scrollIntoView({ block: 'center' }));
      await capture('work-assignments');
      await links.filter({ hasText: 'Candid Photographer' }).first().click();
      await button('Fill vacancy').click();
      await page.getByLabel('Team member', { exact: true }).click();
      await page.getByRole('option', { name: 'Anaya Shah' }).click();
      await page
        .getByRole('dialog')
        .getByRole('button', { name: 'Fill vacancy' })
        .click();
      await page.getByText('Confirm assignment', { exact: true }).waitFor();
      const assigned = await c.workAssignments.findOne({
        memberName: 'Anaya Shah',
      });
      assert.equal(assigned?.intervals[0].allDay, true);
      await send({
        type: 'booking.change',
        id: accepted.id,
        reason: 'Client confirmed arrival and departure',
        change: { ...event, kind: 'schedule', eventId: accepted.events[0].id },
      });
      const updated = await c.workAssignments.findOne({ _id: assigned!._id });
      assert.equal(updated?.intervals[0].allDay, undefined);
      assert.equal(updated?.intervals[0].report, '2027-01-16T09:00');
      assert.equal(
        (await current()).data.documents.find((d) => d.id === accepted.orderId)
          ?.events[0].start,
        '',
      );
      await page.goto(booking + '?tab=crew');
      await page.getByText(/11 required · 1 assigned · 10 vacant/).waitFor();
      await page
        .getByText(/Anaya Shah/)
        .first()
        .waitFor();
      await page
        .getByText('Crew requirements', { exact: true })
        .evaluate((el: HTMLElement) => el.scrollIntoView({ block: 'center' }));
      await capture('booking-staffing');
      await page.setViewportSize({ width: 390, height: 844 });
      await page
        .getByText('Crew requirements', { exact: true })
        .evaluate((el: HTMLElement) => el.scrollIntoView({ block: 'start' }));
      await capture('booking-mobile');
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth),
        390,
      );
      await page.setViewportSize(desktop);
      await page.goto(origin + '/activity-log?business=1');
      await page.getByText(/Vacancies opened.*11 positions/).waitFor();
      await page.goto(origin + '/documents/' + legacy);
      assert.equal(await print('after'), old);
      assert.deepEqual(broadReads, []);
      assert.deepEqual(errors, []);
    } catch (e) {
      console.error(
        errors,
        (await page.locator('body').innerText()).slice(-1200),
      );
      throw e;
    }
  },
);

import { standardTopics } from '../server/estimateDefaults.js';
import { text as samples } from './estimateDefaultsFixture.js';
test(
  'Owner manages required pages in Documents and a legacy quotation automatically includes them',
  { skip: !root || !chrome || !process.env.IAM_TEST_MONGODB_URI },
  async (t) => {
    const { chromium } = await import(
      join(root!, 'node_modules/playwright-core/index.mjs')
    );
    const { origin, send, password, call } = await fixture(
      t,
      join(root!, 'dist'),
    );
    const id = await send(draft);
    await send({ type: 'quote.issue', id, version: 1 }, 'owner', 422);
    assert.equal(
      (await call('structured-estimates/defaults', {}, 'manager')).status,
      403,
    );
    const browser = await chromium.launch({ executablePath: chrome });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1440, height: 940 },
      colorScheme: 'light',
    });
    page.setDefaultTimeout(5000);
    const click = (name: string) =>
      page.getByRole('button', { name, exact: true }).click();
    const field = (name: string) => page.getByLabel(name, { exact: true });
    const open = () =>
      page.getByText('Quotation setup', { exact: true }).click();
    const dir = process.env.QUOTATION_TEST_ARTIFACTS;
    await page.goto(origin + '/settings/documents');
    await page.locator('input[name=email]').fill('owner@example.test');
    await page.locator('input[name=password]').fill(password);
    await click('Sign in');
    await open();
    await click('Edit standard pages');
    for (const [i, topic] of standardTopics.entries())
      await field(topic).fill(samples[i]);
    await field('Instagram').fill('https://example.test/studio');
    for (const [index, percentage] of [10, 50, 40].entries())
      assert.equal(await field(`Default milestone ${index + 1} (%)`).inputValue(), String(percentage));
    await click('Save standard pages');
    await click('Edit Additional services rate card');
    await click('Add Service');
    await field('Service name').fill('Additional camera');
    await field('Category').fill('Event coverage');
    await field('Billing unit').fill('camera kit');
    await click('Create catalogue record');
    await page
      .getByRole('row')
      .filter({ hasText: 'Additional camera' })
      .getByText('Included', { exact: true })
      .waitFor();
    await click('Back to Estimate Defaults');
    await click('Approve Estimate Defaults');
    await page
      .getByText('12 of 12 sections completed', { exact: true })
      .waitFor();
    await page.reload();
    await open();
    await click('Edit Additional services rate card');
    await page.getByText('camera kit', { exact: true }).waitFor();
    await page
      .getByRole('row')
      .filter({ hasText: 'FPV Drone' })
      .getByText('Included', { exact: true })
      .waitFor();
    for (const [mode, width] of [
      ['desktop', 1440],
      ['mobile', 390],
    ] as const) {
      await page.setViewportSize({ width, height: 940 });
      await page
        .getByText('Quotation setup', { exact: true })
        .evaluate((e: HTMLElement) => e.scrollIntoView({ block: 'start' }));
      await page.evaluate(() => document.fonts.ready);
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      if (dir)
        await page.screenshot({ path: join(dir, 'defaults-' + mode + '.png') });
    }
    const doc = await send({ type: 'quote.issue', id, version: 1 });
    await page.goto(origin + '/documents/' + doc);
    await page
      .getByText('Additional Services & Enhancements', { exact: true })
      .waitFor();
    if (dir)
      await page.pdf({
        path: join(dir, 'legacy-rate-review.pdf'),
        preferCSSPageSize: true,
        printBackground: true,
      });
    const body = await page.locator('.document-paper').innerText();
    for (const name of [
      ...standardTopics,
      'Additional camera',
      'Price on request',
    ])
      assert.ok(body.toLowerCase().includes(name.toLowerCase()), name);
  },
);

test(
  'Quotation setup preserves the estimate and tracks owner approval',
  {
    skip: !root || !chrome || !process.env.IAM_TEST_MONGODB_URI,
  },
  async (t) => {
    const before = process.env.STUDIO_SETUP_BASELINE;
    const { chromium } = await import(
      join(root!, 'node_modules/playwright-core/index.mjs')
    );
    const { origin, password, send } = await fixture(
      t,
      before || join(root!, 'dist'),
    );
    const browser = await chromium.launch({ executablePath: chrome });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'dark',
    });
    page.setDefaultTimeout(6000);
    const button = (name: string) =>
      page.getByRole('button', { name, exact: true });
    const dir = process.env.QUOTATION_TEST_ARTIFACTS;
    await page.goto(origin + '/estimates/new');
    await page.locator('input[name=email]').fill('owner@example.test');
    await page.locator('input[name=password]').fill(password);
    await button('Sign in').click();
    const pricing = page.locator('#estimate-pricing');
    if (!before) {
      await page.locator('#client-name').fill('Local draft review');
      await button('Continue').click();
      await button('Edit Event').click();
      await page.getByLabel('Event name', { exact: true }).fill('Ceremony');
      await page.getByLabel('Date', { exact: true }).click();
      await button('Today').click();
      await button('Done').click();
      await button('Continue').click();
      await button('Continue').click();
    }
    const warning = before
      ? pricing.getByText(/Before issuing, complete Settings/)
      : pricing.getByText('Quotation setup incomplete', { exact: true });
    await warning.waitFor();
    for (const [device, width] of [
      ['desktop', 1440],
      ['mobile', 390],
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      await pricing.scrollIntoViewIfNeeded();
      if (dir)
        await pricing.screenshot({
          path: join(
            dir,
            (before ? 'before' : 'after') + '-' + device + '.png',
          ),
        });
    }
    if (before) return;
    const id = await send(draft);
    await send({ type: 'quote.issue', id, version: 1 }, 'owner', 422);
    await pricing.getByLabel('Notes & Studio Terms', { exact: true }).fill('Preserve this note');
    await pricing.getByLabel(/Combined package price/).fill('35000');
    await button('Continue').click();
    await button('Preview Draft').click();
    await page.getByRole('dialog', { name: 'Draft Estimate Preview' }).waitFor();
    await page.keyboard.press('Escape');
    await button('Back').click();
    await pricing
      .getByRole('link', { name: /Configure Estimate Defaults/ })
      .click();
    await page.waitForURL(
      (url) =>
        url.pathname.endsWith('/settings/documents') &&
        url.searchParams.get('tool') === 'estimate-defaults',
    );
    await page
      .getByText('1 of 12 sections completed', { exact: true })
      .waitFor()
      .catch(async (error: Error) => {
        throw new Error((await page.locator('main').innerText()).slice(-2200), {
          cause: error,
        });
      });
    assert.ok(await button('Approve Estimate Defaults').isDisabled());
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    if (dir) await page.screenshot({ path: join(dir, 'checklist-mobile.png') });
    await page.setViewportSize({ width: 820, height: 900 });
    await page.evaluate(
      () => (document.documentElement.dataset.appearance = 'dark'),
    );
    await page
      .getByText('1 of 12 sections completed', { exact: true })
      .waitFor();
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await page.evaluate(
      () => (document.documentElement.dataset.appearance = 'system'),
    );
    await page.emulateMedia({ colorScheme: 'dark' });
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await page.emulateMedia({ colorScheme: 'light' });
    await page.evaluate(
      () => (document.documentElement.dataset.appearance = 'light'),
    );
    await page.setViewportSize({ width: 390, height: 900 });
    await page
      .getByRole('button', { name: 'Configure Booking and payment terms' })
      .click();
    await page
      .getByLabel('Booking and payment', { exact: true })
      .fill(samples[0]);
    await button('Save section').click();
    await page
      .getByText('2 of 12 sections completed', { exact: true })
      .waitFor();
    await button('Edit standard pages').click();
    for (const [i, topic] of standardTopics.entries())
      await page.getByLabel(topic, { exact: true }).fill(samples[i]);
    await page
      .getByLabel('Instagram', { exact: true })
      .fill('https://example.test/studio');
    for (const [index, percentage] of [10, 50, 40].entries())
      assert.equal(await page.getByLabel(`Default milestone ${index + 1} (%)`, { exact: true }).inputValue(), String(percentage));
    await button('Save standard pages').click();
    await page
      .getByText('11 of 12 sections completed', { exact: true })
      .waitFor();
    await send({ type: 'quote.issue', id, version: 1 }, 'owner', 422);
    await button('Approve Estimate Defaults').click();
    await page
      .getByText('12 of 12 sections completed', { exact: true })
      .waitFor();
    if (dir) {
      await page.setViewportSize({ width: 1440, height: 940 });
      await page
        .getByText('12 of 12 sections completed', { exact: true })
        .scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(dir, 'checklist-desktop.png') });
    }
    assert.ok(await send({ type: 'quote.issue', id, version: 1 }));
    await page.getByRole('link', { name: 'Return to estimate' }).click();
    await pricing.getByText(/Standard Quotation Pages/).waitFor();
    assert.equal(await warning.count(), 0);

    assert.equal(
      await pricing
        .getByLabel('Notes & Studio Terms', { exact: true })
        .inputValue(),
      'Preserve this note',
    );
    await button('Client Details').click();
    assert.equal(await page.locator('#client-name').inputValue(), 'Local draft review');
  },
);

test(
  'Rate card management reviews imports, prevents duplicates and preserves archived services',
  {
    skip: !root || !chrome || !process.env.IAM_TEST_MONGODB_URI,
  },
  async (t) => {
    const before = process.env.STUDIO_RATE_CARD_BASELINE;
    const { chromium } = await import(
      join(root!, 'node_modules/playwright-core/index.mjs')
    );
    const { origin, password, call } = await fixture(
      t,
      before || join(root!, 'dist'),
    );
    const browser = await chromium.launch({ executablePath: chrome });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1440, height: 940 },
    });
    await page.addInitScript(() =>
      localStorage.setItem('studio-appearance', 'dark'),
    );
    page.setDefaultTimeout(7000);
    const button = (name: string) =>
      page.getByRole('button', { name, exact: true });
    const field = (name: string) => page.getByLabel(name, { exact: true });
    const dir = process.env.QUOTATION_TEST_ARTIFACTS;
    await page.goto(origin + '/settings/documents');
    await page.locator('input[name=email]').fill('owner@example.test');
    await page.locator('input[name=password]').fill(password);
    await button('Sign in').click();
    await page.getByText('Quotation setup', { exact: true }).click();
    await button(
      (before ? 'Configure' : 'Edit') + ' Additional services rate card',
    ).click();
    if (before) {
      await button('Add Service').click();
      const empty = page.getByRole('heading', {
        name: 'Add Service',
        exact: true,
      });
      for (const [device, width] of [
        ['desktop', 1440],
        ['mobile', 390],
      ] as const) {
        await page.setViewportSize({ width, height: 940 });
        await page.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            ),
        );
        await empty.evaluate((el: HTMLElement) =>
          el.scrollIntoView({ block: 'start' }),
        );
        if (dir)
          await page.screenshot({
            path: join(dir, 'rate-card-before-' + device + '.png'),
          });
      }
      return;
    }
    const heading = page.getByRole('heading', {
      name: 'Additional Services Rate Card',
      exact: true,
    });
    await heading.waitFor();
    const row = (name: string) =>
      page
        .getByRole('row')
        .filter({ has: page.getByRole('rowheader', { name, exact: true }) });
    await row('FPV Drone').getByText('Included', { exact: true }).waitFor();
    assert.equal(await page.getByRole('rowheader').count(), 19);
    assert.equal(
      (
        await call(
          'structured-estimates/defaults/rate-card',
          undefined,
          'manager',
        )
      ).status,
      403,
    );
    const first = row('8 × 12 ft');
    await first.getByText('₹15,000', { exact: true }).waitFor();
    assert.ok(
      await first.getByRole('checkbox', { name: /Include/ }).isDisabled(),
    );
    await button('Edit Prices').click();
    await field('8 × 12 ft (₹)').fill('15250.75');
    await first.getByRole('checkbox', { name: /Include/ }).uncheck();
    await button('Save Changes').click();
    await first.getByText('₹15,250.75', { exact: true }).waitFor();
    await first.getByText('Excluded', { exact: true }).waitFor();
    await page.reload();
    await page.getByText('Quotation setup', { exact: true }).click();
    await button('Edit Additional services rate card').click();
    await first.getByText('₹15,250.75', { exact: true }).waitFor();
    await button('Preview Rate Card').click();
    assert.equal(
      await page
        .getByRole('dialog', { name: 'Preview Rate Card' })
        .getByRole('rowheader', { name: '8 × 12 ft', exact: true })
        .count(),
      0,
    );
    await page
      .getByRole('dialog', { name: 'Preview Rate Card' })
      .getByRole('button', { name: 'Close', exact: true })
      .click();
    await button('Restore Default Prices').click();
    const restore = page.getByRole('dialog', {
      name: 'Restore Default Prices',
    });
    await restore.getByText('₹15,000', { exact: true }).waitFor();
    if (dir)
      await restore.screenshot({ path: join(dir, 'restore-preview.png') });
    await restore.getByRole('button', { name: 'Cancel', exact: true }).click();
    await first.getByText('₹15,250.75', { exact: true }).waitFor();
    await button('Restore Default Prices').click();
    await button('Confirm Restore').click();
    await first.getByText('₹15,000', { exact: true }).waitFor();
    await first.getByText('Excluded', { exact: true }).waitFor();
    await button('Import Starter Rates').click();
    const dialog = page.getByRole('dialog', { name: 'Preview Starter Rates' });
    await dialog
      .getByText('All starter rates already exist or are archived.')
      .waitFor();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await button('Add Service').click();
    await page.getByText('Advanced Options', { exact: true }).waitFor();
    assert.equal(await field('Catalogue description').isVisible(), false);
    if (dir) await page.screenshot({ path: join(dir, 'add-service.png') });
    await field('Service name').fill('Venue uplighting');
    await field('Category').fill('Custom lighting');
    await field('Billing unit').fill('lighting rig');
    await page.getByRole('checkbox', { name: /Price on request/ }).uncheck();
    await field('Rate (₹)').fill('1950.50');
    await button('Create catalogue record').click();
    await row('Venue uplighting')
      .getByText('lighting rig', { exact: true })
      .waitFor();
    await button('Edit Venue uplighting').click();
    await field('Rate (₹)').fill('2000');
    await button('Save catalogue revision').click();
    await row('Venue uplighting')
      .getByText('₹2,000', { exact: true })
      .waitFor();
    await button('Add Service').click();
    await field('Service name').fill(' Venue   UPLIGHTING ');
    await field('Category').fill('CUSTOM lighting');
    await button('Create catalogue record').click();
    await page
      .getByRole('alert')
      .filter({
        hasText: 'A service with this name and category already exists.',
      })
      .waitFor();
    await button('Cancel').click();
    await field('Filter by category').fill('LIGHTING');
    assert.equal(await page.getByRole('rowheader').count(), 1);
    const custom = row('Venue uplighting');
    await custom.getByText('Included', { exact: true }).waitFor();
    await field('Filter by category').fill('');
    for (const [device, width] of [
      ['desktop', 1440],
      ['mobile', 390],
    ] as const) {
      await page.setViewportSize({ width, height: 940 });
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
      await heading.evaluate((el: HTMLElement) =>
        el.scrollIntoView({ block: 'start' }),
      );
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      if (dir)
        await page.screenshot({
          path: join(dir, 'rate-card-after-' + device + '.png'),
        });
    }
    await button('Archive Venue uplighting').click();
    await button('Archive service').click();
    await page.getByText('Service archived.', { exact: true }).waitFor();
    await field('Show archived').check();
    await custom.getByText('Archived', { exact: true }).waitFor();
    await page.reload();
    await page.getByText('Quotation setup', { exact: true }).click();
    await button('Edit Additional services rate card').click();
    await field('Show archived').check();
    await custom.getByText('Archived', { exact: true }).waitFor();
    await field('Show archived').uncheck();
    await button('Archive FPV Drone').click();
    await button('Archive service').click();
    await page.getByText('Service archived.', { exact: true }).waitFor();
    await button('Import Starter Rates').click();
    await page
      .getByText('All starter rates already exist or are archived.')
      .waitFor();
    await page
      .getByRole('dialog', { name: 'Preview Starter Rates' })
      .getByRole('button', { name: 'Close', exact: true })
      .click();
    const service = {
      kind: 'service',
      name: 'Concurrent test',
      category: 'Test',
      description: '',
      archived: false,
      unit: 'kit',
      unitPaise: 0,
      onRequest: true,
      variants: [],
    };
    const replies = await Promise.all(
      [1, 2].map(() =>
        call('structured-estimates/defaults', {
          requestId: crypto.randomUUID(),
          revision: 0,
          value: service,
        }),
      ),
    );
    assert.deepEqual(replies.map((reply) => reply.status).sort(), [200, 409]);
  },
);

test(
  'Rate-card initialization preserves an existing catalogue and imports only missing defaults',
  {
    skip: !process.env.IAM_TEST_MONGODB_URI,
  },
  async (t) => {
    const { call, c } = await fixture(t);
    const path = 'structured-estimates/defaults/rate-card';
    const record = {
      kind: 'service',
      name: 'FPV Drone',
      category: 'Drone & Aerial Coverage',
      description: 'Owner catalogue',
      unit: 'event',
      unitPaise: 777700,
      variants: [],
      archived: false,
      includeByDefault: true,
    };
    const created = await call('structured-estimates/defaults', {
      requestId: crypto.randomUUID(),
      revision: 0,
      value: record,
    });
    assert.equal(created.status, 200, await created.clone().text());
    const init = await call(path, {
      requestId: crypto.randomUUID(),
      revision: 0,
      initialize: true,
    });
    assert.equal(init.status, 200);
    assert.equal((await init.json()).version, 0);
    const preview = await call(path);
    assert.equal((await preview.json()).items.length, 18);
    const imported = await call(path, {
      requestId: crypto.randomUUID(),
      revision: 0,
    });
    assert.equal(imported.status, 200);
    assert.equal((await imported.json()).version, 18);
    const existing = await c.estimateCatalog.findOne({
      head: true,
      'value.name': 'FPV Drone',
    });
    assert.deepEqual(existing?.value, record);
    assert.equal(
      await c.estimateCatalog.countDocuments({
        head: true,
        'value.kind': 'service',
        'value.includeByDefault': true,
      }),
      1,
    );
  },
);

test(
  'Estimate audit covers untimed events, draft restoration, and issued-only acceptance',
  {
    skip: !root || !chrome || !process.env.IAM_TEST_MONGODB_URI,
  },
  async (t) => {
    const baseline = process.env.STUDIO_ESTIMATE_AUDIT_BASELINE;
    const { chromium } = await import(
      join(root!, 'node_modules/playwright-core/index.mjs')
    );
    const { origin, password, c, send, current } = await fixture(
      t,
      baseline || join(root!, 'dist'),
    );
    await sampleDefaults(c);
    await c.estimateCatalog.updateOne(
      { 'value.kind': 'proposal' },
      {
        $unset: { 'value.proposal.instagram': '' },
        $set: {
          'value.approvedStandard': !!baseline,
          'value.proposal.sections.0.text':
            '**Booking terms**\n- Final dates are confirmed with the studio.',
        },
      },
    );
    const browser = await chromium.launch({ executablePath: chrome });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1440, height: 940 },
    });
    await page.addInitScript(() =>
      localStorage.setItem('studio-appearance', 'dark'),
    );
    page.setDefaultTimeout(7000);
    const button = (name: string) =>
      page.getByRole('button', { name, exact: true });
    const field = (name: string) => page.getByLabel(name, { exact: true });
    const dir = process.env.QUOTATION_TEST_ARTIFACTS;
    const login = async (path: string) => {
      await page.goto(origin + path);
      await page.locator('input[name=email]').fill('owner@example.test');
      await page.locator('input[name=password]').fill(password);
      await button('Sign in').click();
    };
    if (baseline) {
      // The archived frontend is served by the current test backend. Replay the old readiness contract.
      await page.route('**/structured-estimates/defaults', async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        await route.fulfill({
          response,
          json: {
            ...json,
            missing: ['Studio social link (Instagram or YouTube)'],
          },
        });
      });
      const id = await send(draft);
      await login('/estimates/' + id);
      await button('Accept This Version').waitFor();
      await page
        .getByText('Quotation setup incomplete', { exact: true })
        .waitFor();
      assert.ok(await button('Issue Estimate').isDisabled());
      for (const [device, width] of [
        ['desktop', 1440],
        ['mobile', 390],
      ] as const) {
        await page.setViewportSize({ width, height: 940 });
        await page.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            ),
        );
        if (dir)
          await page.screenshot({
            path: join(dir, 'audit-before-' + device + '.png'),
          });
      }
      return;
    }
    await login('/estimates/new');
    await field('Client name').fill('Estimate audit fixture');
    await button('Continue').click();
    await button('Edit Event').click();
    await field('Event name').fill('Ceremony');
    await field('Date').click();
    await button('Today').click();
    await field('Add crew role').click();
    await page.getByRole('option', { name: 'Candid Photographer', exact: true }).click();
    await button('Done').click();
    await button('Duplicate').click();
    await field('Event name').last().fill('Reception');
    await field('Date').last().click();
    await button('Today').click();
    await button('Done').click();
    assert.equal(await page.getByText('Venue pending · 1 crew positions', { exact: true }).count(), 2);
    await button('Continue').click();
    await page
      .getByRole('checkbox', { name: 'Highlight Film', exact: true })
      .check();
    await field('Highlight Film duration').fill('4–6 min');
    assert.equal(await field('Highlight Film resolution').count(), 0);
    await page
      .getByRole('checkbox', { name: 'Full Function Videos', exact: true })
      .check();
    await field('Full Video resolution').selectOption('Full HD');
    await field('Full Video function coverage').fill('Ceremony only');
    await page
      .getByRole('checkbox', { name: 'Edited Photographs', exact: true })
      .check();
    await field('Photo count').fill('350–450');
    await button('Continue').click();
    await page.getByLabel(/Combined package price/).fill('45000');
    await field('Discount (₹)').fill('1500');
    await page
      .getByRole('link', { name: /Configure Estimate Defaults/ })
      .click();
    await page
      .getByText('11 of 12 sections completed', { exact: true })
      .waitFor();
    await button('Approve Estimate Defaults').click();
    await page
      .getByText('12 of 12 sections completed', { exact: true })
      .waitFor();
    await page.getByRole('link', { name: 'Return to estimate' }).click();
    await page.waitForURL('**/estimates/new#estimate-pricing');
    await button('Customize schedule').click();
    await page.getByText(/Inherited from the approved Studio schedule/).waitFor();
    assert.equal(await field('Milestone 1 name').inputValue(), 'Reserve the date');
    assert.equal(await field('Percentage (%)').first().inputValue(), '33.33');
    await button('Remove milestone 3').click();
    await field('Milestone 1 name').fill('Reservation deposit');
    await field('Percentage (%)').first().fill('25');
    await field('Milestone 2 name').fill('On image handover');
    await page.getByLabel('Amount type').last().selectOption('remaining');
    await page.getByLabel('Payment trigger').last().selectOption('delivery');
    await button('Deliverables').click();
    assert.equal(await field('Highlight Film duration').inputValue(), '4–6 min');
    assert.equal(await field('Full Video resolution').inputValue(), 'Full HD');
    await button('Pricing & Payment Terms').click();
    assert.equal(
      await page.getByLabel(/Combined package price/).inputValue(),
      '45000',
    );
    assert.equal(
      await page
        .getByText('Quotation setup incomplete', { exact: true })
        .count(),
      0,
    );
    await page
      .locator('#estimate-pricing')
      .getByRole('button', { name: 'Preview', exact: true })
      .click();
    const standard = page.getByRole('dialog', {
      name: 'Standard Quotation Pages',
      exact: true,
    });
    await standard.getByText('Booking terms', { exact: true }).waitFor();
    assert.doesNotMatch(await standard.innerText(), /\*\*Booking terms\*\*/);
    await standard.getByRole('button', { name: 'Close', exact: true }).click();
    await button('Continue').click();
    await button('Save Estimate')
      .evaluate((element: HTMLElement) => {
        element.click();
        element.click();
      });
    await button('Issue Estimate').waitFor();
    const saved = (await current()).data.quotes[0];
    assert.equal((await current()).data.quotes.length, 1);
    assert.ok(
      saved.versions[0].events.every(
        (event) => !event.start && !event.end && !event.endDate,
      ),
    );
    assert.deepEqual(
      saved.versions[0].events.map(
        (event) => event.crewRequirements?.[0]?.quantity,
      ),
      [1, 1],
    );
    assert.match(
      saved.versions[0].deliverables.join(' '),
      /4–6 min.*Full HD · Ceremony only.*350–450/,
    );
    assert.equal(await button('Record Client Acceptance').count(), 0);
    await send(
      { type: 'quote.accept', clientAccepted: true, id: saved.id, version: 1 },
      'owner',
      422,
    );
    for (const [device, width] of [
      ['desktop', 1440],
      ['mobile', 390],
    ] as const) {
      await page.setViewportSize({ width, height: 940 });
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      if (dir)
        await page.screenshot({
          path: join(dir, 'audit-after-' + device + '.png'),
        });
    }
    await button('Issue Estimate').click();
    await page.waitForURL('**/documents/*');
    const paper = page.locator('.document-paper');
    assert.match(await paper.innerText(), /4–6 min/);
    assert.match(await paper.innerText(), /₹43,500/);
    assert.doesNotMatch(
      await paper.innerText(),
      /Instagram|YouTube|\*\*Booking terms/,
    );
    if (dir)
      await page.pdf({
        path: join(dir, 'audit-issued.pdf'),
        preferCSSPageSize: true,
        printBackground: true,
      });
    await send(
      { type: 'quote.accept', id: saved.id, version: 1 },
      'owner',
      422,
    );
    await page.goto(origin + '/estimates/' + saved.id);
    await button('Record Client Acceptance').click();
    const confirmation = page.getByRole('dialog', { name: 'Record Client Acceptance' });
    assert.match(await confirmation.innerText(), /Reservation deposit\s+On booking confirmation\s+25%\s+₹10,875/);
    assert.match(await confirmation.innerText(), /On image handover\s+On final delivery\s+—\s+₹32,625/);
    assert.equal(await confirmation.getByRole('textbox').count(), 0);
    for (const [device, width] of [['desktop', 1440], ['mobile', 390]] as const) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await confirmation.evaluate((el) => el.scrollWidth <= el.clientWidth));
      if (dir) await page.screenshot({ path: join(dir, `acceptance-${device}.png`) });
    }
    await send({
      type: 'quote.accept', id: saved.id, version: 1, clientAccepted: true, milestoneLabels: ['Override'],
    }, 'owner', 422);
    const recordAcceptance = confirmation.getByRole('button', { name: 'Record Client Acceptance' });
    assert.ok(await recordAcceptance.isDisabled());
    await page.getByRole('checkbox', { name: /I confirmed that the client/ }).check();
    await recordAcceptance.click();
    await confirmation.waitFor({ state: 'hidden' });
    assert.equal((await current()).data.bookings.length, 0);
    await button('Confirm Booking').click();
    const bookingDialog = page.getByRole('dialog', { name: 'Confirm Booking' });
    const confirmBooking = bookingDialog.getByRole('button', { name: 'Confirm Booking' });
    assert.ok(await confirmBooking.isDisabled());
    await bookingDialog.getByLabel('Owner exception for advance shortfall').fill('Client will pay after confirmation');
    await confirmBooking.click();
    await page.waitForURL('**/bookings/*');
    const final = await current();
    assert.equal(final.data.bookings.length, 1);
    assert.equal(final.data.bookings[0].total, 43500);
    assert.deepEqual(final.data.bookings[0].milestones, final.data.documents.find((doc) => doc.estimateId === saved.id && doc.kind === 'Estimate / Quotation')?.paymentSchedule);
    assert.equal(final.data.payments.length, 0);
  },
);

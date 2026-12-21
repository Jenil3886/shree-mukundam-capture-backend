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
      await label('Client name').fill('Optional crew');
      await label('Event name').fill('Reception');
      await button('Add Event').click();
      await button('Increase Event 2 Drone Operator').click();
      await button('Remove event').last().click();
      assert.equal(await page.locator('.event-crew').count(), 1);
      await label('Date').click();
      await button('Today').click();
      await page.getByLabel(/Combined package price/).fill('1000');
      await page
        .locator('.estimate-summary')
        .getByRole('button', { name: 'Save Estimate' })
        .click();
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
      const first = page.locator('.event-crew').first();
      await first.waitFor();
      assert.match(await first.innerText(), /No matching crew/);
      const candid = label('Event 1 Candid Photographer quantity');
      await button('Increase Event 1 Candid Photographer').click();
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
      await button('Increase Event 1 Cinematographer').click();
      for (const name of Object.values(crewRoles))
        await button('Increase Event 2 ' + name).click();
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
      assert.match(
        await page.locator('.estimate-summary').innerText(),
        /35,000/,
      );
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
        await page.getByLabel(/What changed/).fill(change);
        await page
          .locator('.estimate-summary')
          .getByRole('button', { name: 'Save Revision' })
          .click();
        await page.waitForURL(details);
      };
      await save('Crew requirements for both events');
      await page.evaluate(() => window.scrollTo(0, 0));
      await capture('version-history');
      await button('Preview Estimate').click();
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
      await candid.fill('4');
      await save('Two more photographers');
      await page.getByText('Crew required · 13', { exact: true }).waitFor();
      await button(/^V2/).click();
      await page.getByText('Crew required · 11', { exact: true }).waitFor();
      assert.equal(await c.workAssignments.countDocuments(), 0);
      await button('Accept This Version').click();
      await page
        .getByRole('dialog', { name: 'Confirm Booking' })
        .getByRole('button', { name: 'Confirm Booking' })
        .click();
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

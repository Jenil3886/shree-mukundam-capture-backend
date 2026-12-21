import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { draft, fixture } from './crewFixture.js';
import { sampleDefaults } from './estimateDefaultsFixture.js';

const {
  STUDIO_TEST_ROOT: root,
  STUDIO_TEST_CHROME: chrome,
  STUDIO_TEST_ARTIFACTS: artifacts,
  IAM_TEST_MONGODB_URI: mongo,
} = process.env;

test(
  'booking crew follows the current IST schedule and preserves accepted scope',
  {
    skip: !root || !chrome || !mongo,
  },
  async (t) => {
    assert.match(mongo!, /^mongodb:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/|$)/);
    const { current, send, password, origin, c, db } = await fixture(
      t,
      join(root!, 'dist'),
    );
    assert.match(db.databaseName, /^crew_test_[0-9a-f]{32}$/);
    await sampleDefaults(c);
    const ceremony = {
      coverage: ['Photography'],
      crewRequirements: [
        {
          code: 'candidPhotographer',
          label: 'Candid Photographer',
          quantity: 2,
        },
      ],
      venue: '',
      start: '',
      end: '',
    };
    const estimateId = await send({
      ...draft,
      version: {
        ...draft.version,
        events: [
          {
            ...ceremony,
            name: 'Reception',
            date: '2030-02-05',
            start: '18:30',
            end: '22:00',
            venue: 'River Hall',
          },
          { ...ceremony, name: 'Haldi', date: '2030-02-01' },
          {
            ...ceremony,
            name: 'Wedding',
            date: '2030-02-02',
            endDate: '2030-02-03',
            start: '21:00',
            end: '00:30',
            venue: 'Garden Hall',
          },
        ],
      },
    });
    const documentId = await send({
      type: 'quote.issue',
      id: estimateId,
      version: 1,
    });
    const original = (await current()).data.documents.find(
      (doc) => doc.id === documentId,
    );
    const bookingId = await send({
      type: 'quote.accept',
      id: estimateId,
      version: 1,
      clientAccepted: true,
    });
    const booking = (await current()).data.bookings.find(
      (item) => item.id === bookingId,
    )!;
    const order = (await current()).data.documents.find(
      (doc) => doc.id === booking.orderId,
    );
    const reception = booking.events.find(
      (event) => event.name === 'Reception',
    )!;
    const { chromium } = await import(
      join(root!, 'node_modules/playwright-core/index.mjs')
    );
    const browser = await chromium.launch({ executablePath: chrome });
    t.after(() => browser.close());
    const page = await browser.newPage({
      timezoneId: 'Pacific/Honolulu',
      viewport: { width: 1440, height: 950 },
    });
    page.setDefaultTimeout(7500);
    await page.route('**/*', (route) =>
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
    const bookingUrl = origin + '/bookings/' + bookingId;
    await page.goto(bookingUrl);
    await page.locator('input[name=email]').fill('owner@example.test');
    await page.locator('input[name=password]').fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    const card = (name: string) =>
      page.getByRole('article', { name, exact: true });
    await card('Wedding').waitFor();
    assert.deepEqual(
      await page
        .getByRole('article')
        .getByRole('heading', { level: 3 })
        .allTextContents(),
      ['Haldi', 'Wedding', 'Reception'],
    );
    assert.deepEqual(
      await card('Haldi').getByRole('listitem').allTextContents(),
      ['1 Feb 2030'],
    );
    assert.deepEqual(
      await card('Wedding').getByRole('listitem').allTextContents(),
      ['2 Feb 2030 – 3 Feb 2030', '09:00 PM – 12:30 AM IST', 'Garden Hall'],
    );
    assert.deepEqual(
      await card('Reception').getByRole('listitem').allTextContents(),
      ['5 Feb 2030', '06:30 PM – 10:00 PM IST', 'River Hall'],
    );
    await card('Reception')
      .getByRole('link', { name: 'View vacancies' })
      .click();
    await page.locator('a.work-row').first().waitFor();
    assert.equal(await page.locator('a.work-row').count(), 2);
    assert.match(
      await page.locator('a.work-row').first().innerText(),
      /5 Feb 2030 · 06:30 PM – 10:00 PM IST/,
    );

    await send({
      type: 'booking.change',
      id: bookingId,
      reason: 'Client approved the new date and venue',
      change: {
        kind: 'schedule',
        eventId: reception.id,
        date: '2030-01-31',
        start: '18:00',
        end: '',
        venue: 'New Hall',
      },
    });
    await page.goto(bookingUrl + '?tab=crew');
    await card('Reception').getByText('31 Jan 2030', { exact: true }).waitFor();
    assert.deepEqual(
      await page
        .getByRole('article')
        .getByRole('heading', { level: 3 })
        .allTextContents(),
      ['Reception', 'Haldi', 'Wedding'],
    );
    assert.deepEqual(
      await card('Reception').getByRole('listitem').allTextContents(),
      ['31 Jan 2030', 'Starts at 06:00 PM IST', 'New Hall'],
    );
    assert.match(
      await card('Reception').innerText(),
      /2 required · 0 assigned · 2 vacant/,
    );
    if (artifacts)
      await page.screenshot({ path: join(artifacts, 'crew-desktop.png') });

    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    if (artifacts) {
      await page.getByRole('heading', { name: 'Crew requirements' }).evaluate((heading: HTMLElement) => {
        heading.scrollIntoView({ block: 'start' });
        window.scrollBy(0, -76);
      });
      await page.screenshot({ path: join(artifacts, 'crew-mobile.png') });
    }
    await card('Reception')
      .getByRole('link', { name: 'View vacancies' })
      .click();
    const vacancy = page.locator('a.work-row').first();
    await vacancy.waitFor();
    assert.match(
      await vacancy.innerText(),
      /31 Jan 2030 · Starts at 06:00 PM IST/,
    );
    assert.doesNotMatch(await vacancy.innerText(), /00:00|24:00|Report/);
    await vacancy.click();
    await page
      .getByText('31 Jan 2030 · Starts at 06:00 PM IST', { exact: true })
      .waitFor();
    await page.getByRole('button', { name: 'Fill vacancy', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Team member', { exact: true }).click();
    await page.getByRole('option', { name: 'Anaya Shah', exact: true }).click();
    await dialog.getByRole('button', { name: 'Fill vacancy', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm assignment', exact: true }).waitFor();
    await page.goto(bookingUrl + '?tab=crew');
    await card('Reception').getByText(/2 required · 1 assigned · 1 vacant/).waitFor();
    await page.goto(origin + '/calendar/' + reception.id);
    await page
      .getByRole('heading', {
        name: '31 Jan 2030 · Starts at 06:00 PM IST',
        exact: true,
      })
      .waitFor();

    const saved = await current();
    assert.deepEqual(
      saved.data.documents.find((doc) => doc.id === documentId),
      original,
    );
    assert.deepEqual(
      saved.data.documents.find((doc) => doc.id === booking.orderId),
      order,
    );
    assert.equal(
      await c.workAssignments.countDocuments({ 'scope.projectId': bookingId }),
      6,
    );
  },
);

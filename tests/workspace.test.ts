import { linkedJob } from '../server/editing.js';
import { studioBrand, studioContactText } from '../server/workspaceModel.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyCommand,
  blankWorkspace,
  commandSchema,
  viewFor,
  type WorkspaceCommand,
  type Actor,
} from '../server/workspaceCommands.js';
import {
  netReceived,
  outstanding,
  expensesPaid,
  expensesFor,
  uid,
} from '../server/workspaceModel.js';

const owner: Actor = { role: 'owner' };
const balance = [{ id: 'advance', name: 'On booking', paymentTrigger: 'booking', mode: 'remaining', value: 0 }] as const;
const split = [
  { id: 'advance', name: 'Booking Advance', paymentTrigger: 'booking', mode: 'fixed', value: 1000000 },
  { id: 'event', name: 'Event Instalment', paymentTrigger: 'event-start', mode: 'fixed', value: 4000000 },
  { id: 'delivery', name: 'Album Delivery Instalment', paymentTrigger: 'delivery', mode: 'remaining', value: 0 },
] as const;

function bookingFixture() {
  let data = blankWorkspace();
  const client = {
    name: 'પરીક્ષણ ગ્રાહક',
    phone: '',
    couple: '',
    address: 'અમદાવાદ',
  };
  const event = {
    name: 'Wedding',
    date: '2026-12-14',
    start: '09:00',
    end: '12:00',
    venue: 'અમદાવાદ',
    coverage: ['Photography' as const],
  };
  const command = (value: WorkspaceCommand, actor: Actor = owner) => {
    const write = applyCommand(data, value, actor);
    data = write.data;
    return write.result;
  };
  const quote = command({
    type: 'quote.save',
    client,
    version: {
      events: [event],
      deliverables: ['Album'],
      paymentTerms: [...split],
      price: 65000,
      extras: 0,
      discount: 0,
      terms: 'Terms',
      change: '',
    },
  }).id!;
  command({
    type: 'quote.save',
    id: quote,
    client,
    version: {
      events: [event],
      deliverables: ['Album'],
      paymentTerms: [...split],
      price: 80000,
      extras: 0,
      discount: 0,
      terms: 'Terms',
      change: 'Updated coverage',
    },
  });
  command({ type: 'quote.issue', id: quote, version: 2 });
  const booking = command({
    type: 'quote.accept',
    clientAccepted: true,
    id: quote,
    version: 2,
  }).id!;
  return { command, data: () => data, booking, quote, event };
}

test('accepting one revision is stable and issued snapshots are immutable', () => {
  const f = bookingFixture();
  assert.equal(
    f.command({
      type: 'quote.accept',
      clientAccepted: true,
      id: f.quote,
      version: 2,
    }).id,
    f.booking,
  );
  assert.throws(
    () =>
      f.command({
        type: 'quote.accept',
        clientAccepted: true,
        id: f.quote,
        version: 1,
      }),
    /different version/,
  );
  const book = f.data().bookings[0];
  const original = structuredClone(
    f.data().documents.find((doc) => doc.id === book.orderId)!,
  );
  assert.equal(original.deliverables.includes('Album'), true);
  assert.equal(original.rows.at(-1)?.label, 'Album Delivery Instalment');
  assert.equal(original.terms, 'Terms');
  f.command({
    type: 'booking.change',
    id: f.booking,
    reason: 'Reschedule',
    change: {
      kind: 'schedule',
      eventId: book.events[0].id,
      date: '2026-12-15',
      start: '10:00',
      end: '13:00',
      venue: 'સુરત',
    },
  });
  assert.equal(f.data().bookings.length, 1);
  assert.equal(f.data().bookings[0].total, 80000);
  assert.deepEqual(
    f.data().documents.find((doc) => doc.id === book.orderId),
    original,
  );
});

test('estimate versions issue distinct revision snapshots under the same number', () => {
  const f = bookingFixture();
  const first = f.command({
    type: 'quote.issue',
    id: f.quote,
    version: 1,
  }).id!;
  const second = f.command({
    type: 'quote.issue',
    id: f.quote,
    version: 2,
  }).id!;
  const original = f.data().documents.find((doc) => doc.id === first)!;
  const revision = f.data().documents.find((doc) => doc.id === second)!;
  assert.notEqual(first, second);
  assert.equal(original.number, 'EST-000001');
  assert.equal(revision.number, 'EST-000001');
  assert.equal(original.total, 65000);
  assert.equal(revision.total, 80000);
  assert.match(original.note, /^Version 1/);
  assert.match(revision.note, /^Version 2/);
});

test('acceptance copies the precise issued schedule and rejects legacy omissions and overrides', () => {
  let data = blankWorkspace();
  const client = { name: 'Fixture client', phone: '', couple: '', address: '' };
  const apply = (command: unknown) => {
    const result = applyCommand(data, commandSchema.parse(command), owner);
    data = result.data;
    return result.result.id!;
  };
  const version = {
    events: [{ name: 'Portrait', date: '2026-12-14', venue: '', coverage: ['Photography'] }],
    deliverables: ['Edited gallery'],
    price: 10000.01,
    extras: 37.19,
    discount: 37.19,
    terms: 'Agreed terms',
    change: '',
  };
  const quote = apply({ type: 'quote.save', client, version });
  assert.throws(
    () => apply({ type: 'quote.issue', id: quote, version: 1 }),
    /Add payment milestones/,
  );

  const revised = {
    ...version,
    change: 'Added agreed milestones',
    paymentTerms: [
      { id: uid(), name: 'Reservation deposit', paymentTrigger: 'booking', mode: 'percentage', value: 3333 },
      { id: uid(), name: 'On image handover', paymentTrigger: 'delivery', mode: 'remaining', value: 0 },
    ],
  };
  apply({ type: 'quote.save', id: quote, client, version: revised });
  apply({ type: 'quote.issue', id: quote, version: 2 });
  const issued = structuredClone(data.documents[0]);
  assert.deepEqual(issued.paymentSchedule, [
    { id: revised.paymentTerms[0].id, label: 'Reservation deposit', paymentTrigger: 'booking', amount: 3333, percentage: 33.33 },
    { id: revised.paymentTerms[1].id, label: 'On image handover', paymentTrigger: 'delivery', amount: 6667.01 },
  ]);

  const accept = { type: 'quote.accept', clientAccepted: true, id: quote, version: 2 };
  assert.throws(() => apply({ ...accept, milestoneLabels: ['Override', 'Override', 'Override'] }), /Unrecognized key/);
  assert.throws(() => apply({ ...accept, paymentSchedule: [] }), /Unrecognized key/);
  data.documents[0].paymentSchedule = undefined;
  assert.throws(() => apply(accept), /new revision/);
  assert.equal(data.bookings.length, 0);

  data.documents[0] = issued;
  apply({
    type: 'quote.save',
    id: quote,
    client,
    version: { ...version, price: 20000, change: 'New draft', paymentTerms: [...balance] },
  });
  const bookingId = apply(accept);
  assert.equal(apply(accept), bookingId);
  assert.equal(data.bookings.length, 1);
  assert.equal(data.bookings[0].total, 10000.01);
  assert.deepEqual(data.bookings[0].milestones, issued.paymentSchedule);
  assert.deepEqual(data.documents[0], issued);
  const order = data.documents.find((doc) => doc.id === data.bookings[0].orderId)!;
  assert.deepEqual(order.rows.map((row) => [row.label, row.agreed, row.value]), [
    ['Reservation deposit', 3333, 0],
    ['On image handover', 6667.01, 0],
  ]);
  assert.equal(data.payments.length, 0);
  apply({
    type: 'payment.record', bookingId, milestoneId: revised.paymentTerms[0].id,
    amount: 100, date: '2026-12-14', mode: 'Cash', kind: 'Payment', note: '',
  });
  assert.equal(data.payments.length, 1);
});

test('final bill rows link payment date and method to each receipt snapshot', () => {
  const f = bookingFixture();
  const booking = f.data().bookings[0];
  f.command({
    type: 'payment.record',
    bookingId: f.booking,
    milestoneId: 'advance',
    amount: 10000,
    date: '2026-12-14',
    mode: 'UPI',
    note: '',
    kind: 'Payment',
  });
  f.command({
    type: 'payment.record',
    bookingId: f.booking,
    milestoneId: 'event',
    amount: 15000,
    date: '2026-12-15',
    mode: 'Bank Transfer',
    note: '',
    kind: 'Payment',
  });
  f.command({
    type: 'payment.record',
    bookingId: f.booking,
    milestoneId: 'event',
    amount: 25000,
    date: '2026-12-16',
    mode: 'Cash',
    note: '',
    kind: 'Payment',
  });
  f.command({
    type: 'payment.record',
    bookingId: f.booking,
    milestoneId: 'delivery',
    amount: 30000,
    date: '2026-12-17',
    mode: 'UPI',
    note: '',
    kind: 'Payment',
  });
  const { data, result } = applyCommand(
    f.data(),
    {
      type: 'bill.issue',
      id: booking.id,
    },
    owner,
  );
  const bill = data.documents.find((doc) => doc.id === result.id)!;
  assert.equal(bill.received, 80000);
  assert.equal(bill.total - bill.received, 0);
  assert.deepEqual(
    bill.rows.map((row) => [
      row.receiptNumber,
      row.date,
      row.method,
      row.value,
    ]),
    [
      ['RCP-000001', '2026-12-14', 'UPI', 10000],
      ['RCP-000002', '2026-12-15', 'Bank Transfer', 15000],
      ['RCP-000003', '2026-12-16', 'Cash', 25000],
      ['RCP-000004', '2026-12-17', 'UPI', 30000],
    ],
  );
});

test('receipts, milestone adjustments and vendor payments are independent', () => {
  const f = bookingFixture();
  const pay = (
    amount: number,
    milestoneId: 'advance' | 'event',
    kind: 'Payment' | 'Refund' | 'Correction' = 'Payment',
  ) =>
    f.command({
      type: 'payment.record',
      bookingId: f.booking,
      milestoneId,
      amount,
      date: '2026-12-14',
      mode: 'UPI',
      note: 'Test reference',
      kind,
    });
  pay(10000, 'advance');
  pay(15000, 'event');
  const receipt = structuredClone(f.data().documents.at(-1));
  assert.throws(() => pay(1, 'advance'), /remaining/);
  assert.throws(() => pay(1, 'event', 'Refund'), /valid amount/);
  const expense = f.command({
    type: 'expense.create',
    bookingId: f.booking,
    vendor: 'Freelancer',
    category: 'Freelancer Fee',
    total: 8000,
    date: '2026-12-14',
  }).id!;
  f.command({
    type: 'expense.pay',
    id: expense,
    amount: 3000,
    date: '2026-12-14',
  });
  assert.throws(
    () =>
      f.command({
        type: 'expense.pay',
        id: expense,
        amount: 5001,
        date: '2026-12-14',
      }),
    /vendor balance/,
  );
  const data = f.data(),
    booking = data.bookings[0];
  assert.equal(netReceived(data, booking.id), 25000);
  assert.equal(outstanding(data, booking), 55000);
  assert.equal(data.expenses[0].total - expensesPaid(data.expenses[0]), 5000);
  assert.equal(booking.total - expensesFor(data, booking.id), 72000);
  pay(-2000, 'event', 'Refund');
  pay(2000, 'event', 'Correction');
  assert.equal(netReceived(f.data(), booking.id), 25000);
  assert.deepEqual(
    f.data().documents.find((d) => d.id === receipt?.id),
    receipt,
  );
});

test('overlaps are rejected and an editor sees only assigned work', () => {
  const f = bookingFixture();
  const memberId = uid(),
    alternateId = uid();
  f.command({
    type: 'settings.save',
    settings: {
      ...f.data().settings,
      team: [
        { id: memberId, name: 'Editor', role: 'Editor' },
        { id: alternateId, name: 'Alternate', role: 'Editor' },
      ],
    },
  });
  const b = f.data().bookings[0];
  const shoot = f.command({
    type: 'shoot.create',
    clientId: b.clientId,
    event: { ...f.event, name: 'Other shoot' },
  }).id!;
  f.command({ type: 'shoot.crew', id: b.events[0].id, crew: ['Editor'] });
  assert.throws(
    () => f.command({ type: 'shoot.crew', id: shoot, crew: ['Editor'] }),
    /Crew conflict/,
  );
  f.command({ type: 'shoot.crew', id: shoot, crew: ['Alternate'] });
  const editor: Actor = { role: 'editor', memberId };
  const delivery = {
    type: 'delivery.update' as const,
    bookingId: b.id,
    id: b.deliverables[0].id,
    owner: 'Editor',
    due: '',
    selected: 0,
    stage: 'In editing' as const,
  };
  assert.throws(() => f.command(delivery, editor), /own assignments/);
  f.command(delivery);
  f.command({ ...delivery, selected: 100, stage: 'Selections ready' }, editor);
  f.command({ ...delivery, selected: 100, stage: 'Design sent' }, editor);
  assert.throws(
    () => f.command({ ...delivery, selected: 100, stage: 'Approved' }, editor),
    /Owner confirms/,
  );
  const result = viewFor(f.data(), editor);
  assert.equal(result.bookings[0].deliverables[0].stage, 'Design sent');
  assert.equal(result.bookings[0].total, 0);
  assert.deepEqual(result.clients, []);
  assert.deepEqual(result.documents, []);
  assert.notEqual(
    commandSchema.safeParse({
      type: 'expense.pay',
      id: uid(),
      amount: 1.001,
      date: '2026-12-14',
    }).success,
    true,
  );
});

test('fractional rupees reconcile at the milestone limit', () => {
  const data = blankWorkspace();
  const client = {
    id: uid(),
    name: 'Decimal test',
    phone: '',
    couple: '',
    address: '',
  };
  let state = { ...data, clients: [client] };
  const apply = (command: WorkspaceCommand) => {
    const out = applyCommand(state, command, owner);
    state = out.data;
    return out.result.id!;
  };
  const quote = apply({
    type: 'quote.save',
    clientId: client.id,
    client,
    version: {
      events: [
        {
          name: 'Portrait',
          date: '2026-12-14',
          start: '09:00',
          end: '10:00',
          venue: '',
          coverage: ['Photography'],
        },
      ],
      deliverables: [],
      price: 0.3,
      paymentTerms: [...balance],
      extras: 0,
      discount: 0,
      terms: '',
      change: '',
    },
  });
  apply({ type: 'quote.issue', id: quote, version: 1 });
  const bookingId = apply({
    type: 'quote.accept',
    clientAccepted: true,
    id: quote,
    version: 1,
  });
  for (const amount of [0.1, 0.2])
    apply({
      type: 'payment.record',
      bookingId,
      amount,
      date: '2026-12-14',
      milestoneId: 'advance',
      mode: 'Cash',
      note: '',
      kind: 'Payment',
    });
  assert.equal(outstanding(state, state.bookings[0]), 0);
});

test('draft schedules can be incomplete, and overnight revisions keep their estimate number', () => {
  let data = blankWorkspace();
  const save = (command: WorkspaceCommand) => {
    const { data: updated, result } = applyCommand(
      data,
      commandSchema.parse(command),
      owner,
    );
    data = updated;
    return result;
  };
  const client = { name: 'Overnight test', phone: '', address: '', couple: '' };
  const event = {
    name: 'Wedding',
    date: '2026-12-31',
    start: '17:43',
    end: '',
    venue: '',
    coverage: ['Photography'] as const,
  };
  const version = {
    events: [{ ...event, coverage: [...event.coverage] }],
    deliverables: [],
    price: 109000,
    paymentTerms: [...balance],
    extras: 0,
    discount: 0,
    terms: '',
    change: '',
  };
  const { id } = save({ type: 'quote.save', client, version });
  assert.equal(data.quotes[0].number, undefined);
  assert.throws(
    () =>
      save({
        type: 'quote.save',
        client,
        version: {
          ...version,
          events: [{ ...event, date: '', coverage: ['Photography'] }],
        },
      }),
    /date/,
  );
  const amended = { ...version, change: 'Finalised times' };
  assert.throws(
    () =>
      save({
        type: 'quote.save',
        id,
        client,
        version: {
          ...amended,
          events: [{ ...version.events[0], end: '02:49' }],
        },
      }),
    /later end date/,
  );
  const overnight = {
    ...version.events[0],
    end: '02:49',
    endDate: '2027-01-01',
  };
  save({
    type: 'quote.save',
    id,
    client,
    version: { ...amended, events: [overnight] },
  });
  const other = save({ type: 'quote.save', client, version });
  assert.equal(data.quotes[1].number, undefined);
  save({ type: 'quote.issue', id: other.id!, version: 1 });
  save({ type: 'quote.issue', id: id!, version: 2 });
  assert.deepEqual(
    data.documents.map((doc) => doc.number),
    ['EST-000001', 'EST-000002'],
  );
  save({ type: 'quote.accept', clientAccepted: true, id: id!, version: 2 });
  assert.equal(data.quotes[0].number, 'EST-000002');
  assert.equal(data.bookings[0].events[0].endDate, overnight.endDate);
  assert.equal(data.documents.at(-1)?.events[0].endDate, overnight.endDate);
});

test('a date-only estimate can be accepted and scheduled later', () => {
  const { event } = bookingFixture();
  const dateOnly = {
    name: event.name,
    date: event.date,
    venue: event.venue,
    coverage: event.coverage,
  };
  const result = applyCommand(
    blankWorkspace(),
    commandSchema.parse({
      type: 'quote.save',
      client: { name: 'Date-only client', phone: '', address: '', couple: '' },
      version: {
        events: [dateOnly],
        deliverables: [],
        price: 10000,
        paymentTerms: [...balance],
        extras: 0,
        discount: 0,
        terms: '',
        change: '',
      },
    }),
    owner,
  );
  const issued = applyCommand(
    result.data,
    { type: 'quote.issue', id: result.result.id!, version: 1 },
    owner,
  ).data;
  const accepted = applyCommand(
    issued,
    {
      type: 'quote.accept',
      clientAccepted: true,
      id: result.result.id!,
      version: 1,
    },
    owner,
  ).data;
  const booking = accepted.bookings[0];
  assert.equal(booking.events[0].start, '');
  assert.equal(booking.events[0].end, '');
  assert.equal(booking.total, 10000);
  const updated = applyCommand(
    accepted,
    commandSchema.parse({
      type: 'booking.change',
      id: booking.id,
      reason: 'Times confirmed',
      change: { ...event, kind: 'schedule', eventId: booking.events[0].id },
    }),
    owner,
  ).data;
  assert.equal(updated.bookings[0].events[0].start, event.start);
  assert.equal(updated.quotes[0].versions[0].events[0].start, '');
  assert.equal(updated.documents[0].events[0].start, '');
});

test('new quotations ignore stale durations without validating or storing them', () => {
  const { event } = bookingFixture();
  const makeCommand = (duration: string) => ({
    type: 'quote.save',
    client: { name: 'Video test', phone: '', couple: '', address: '' },
    version: {
      events: [event],
      deliverables: ['stale text'],
      deliverableSelections: [
        { id: uid(), kind: 'Highlight Film', quantity: '1', duration },
        { id: uid(), kind: 'Full Video', quantity: '2' },
        { id: uid(), kind: 'Short Video', duration: 'Up to 1 minute' },
        {
          id: uid(),
          kind: 'Reels',
          quantity: '3',
          duration: 'Approx. 0.5–1 minutes',
        },
        { id: uid(), kind: 'Photo Album', quantity: '1' },
        { id: uid(), kind: 'Edited Photos', photoCount: '100' },
      ],
      price: 75000,
      paymentTerms: [...balance],
      extras: 0,
      discount: 0,
      terms: '',
      change: '',
    },
  });
  const legacy = makeCommand('3 minutes');
  const textOnly = commandSchema.parse({
    ...legacy,
    version: {
      ...legacy.version,
      deliverableSelections: undefined,
      deliverables: ['4 Reels · 30 seconds each', 'Private gallery'],
    },
  });
  assert.deepEqual(
    applyCommand(blankWorkspace(), textOnly, owner).data.quotes[0].versions[0]
      .deliverables,
    ['4 Reels', 'Private gallery'],
  );
  const saved = applyCommand(
    blankWorkspace(),
    commandSchema.parse(makeCommand('Approx. 5–3 minutes')),
    owner,
  );
  const issued = applyCommand(
    saved.data,
    {
      type: 'quote.issue',
      id: saved.result.id!,
      version: 1,
    },
    owner,
  ).data;
  const version = issued.quotes[0].versions[0];
  assert.equal(version.price, 75000);
  assert.ok(
    version.deliverableSelections?.every((item) => !('duration' in item)),
  );
  assert.deepEqual(version.deliverables, [
    '1 Highlight Film',
    '2 Full Video',
    '1 Short Video',
    '3 Reels',
    '1 Photo Album',
    '100 Edited Photos',
  ]);
  assert.deepEqual(issued.documents[0].deliverables, version.deliverables);
});

test('structured selections survive revisions and produce one delivery item per selection with stable IDs', () => {
  const f = bookingFixture();
  const selections = [
    {
      id: uid(),
      kind: 'Reels' as const,
      quantity: '4',
      duration: '30–60 seconds',
    },
    {
      id: uid(),
      kind: 'Photo Album' as const,
      size: '12×18 inches',
      pages: '40',
    },
    { id: uid(), kind: 'Custom' as const, name: 'Legacy gallery' },
    { id: uid(), kind: 'Edited Photos' as const, photoCount: '100' },
  ];
  let data = blankWorkspace();
  const save = (quantity: string, id?: string) => {
    const result = applyCommand(
      data,
      commandSchema.parse({
        type: 'quote.save',
        id,
        client: {
          name: 'Fictional selection test',
          phone: '',
          couple: '',
          address: '',
        },
        version: {
          events: [f.event],
          deliverables: ['stale text'],
          deliverableSelections: selections.map((item, index) =>
            index === 0 ? { ...item, quantity } : item,
          ),
          price: 80000,
          paymentTerms: [...balance],
          extras: 0,
          discount: 0,
          terms: 'Accepted terms',
          change: id ? 'Quantity changed' : '',
        },
      }),
      owner,
    );
    data = result.data;
    return result.result.id!;
  };
  const id = save('4');
  // Simulate a historical version with its original duration and issued PDF data.
  const original = data.quotes[0].versions[0];
  original.deliverableSelections![0].duration = '30–60 seconds';
  original.deliverables[0] = '4 Reels · 30–60 seconds each';
  data = applyCommand(
    data,
    { type: 'quote.issue', id, version: 1 },
    owner,
  ).data;
  const snapshot = structuredClone(data.documents[0]);
  assert.equal(snapshot.deliverables[0], original.deliverables[0]);
  save('6', id);
  assert.deepEqual(data.quotes[0].versions[0], original);
  assert.deepEqual(data.documents[0], snapshot);
  assert.equal(
    data.quotes[0].versions[1].deliverableSelections![0].duration,
    undefined,
  );
  assert.equal(
    data.quotes[0].versions[0].deliverables[0],
    '4 Reels · 30–60 seconds each',
  );
  assert.equal(data.quotes[0].versions[1].deliverables[0], '6 Reels');
  data = applyCommand(
    data,
    { type: 'quote.issue', id, version: 2 },
    owner,
  ).data;
  const accept = {
    type: 'quote.accept' as const,
    clientAccepted: true as const,
    id,
    version: 2,
  };
  data = applyCommand(data, accept, owner).data;
  data = applyCommand(data, accept, owner).data;
  assert.equal(data.bookings.length, 1);
  const linked = linkedJob(data, data.bookings[0]);
  assert.equal(linked.outputs.at(-1)?.quantity, 100);
  const ranged = structuredClone(data);
  const photos = ranged.quotes[0].versions[1].deliverableSelections!.at(-1)!;
  photos.photoCount = '300–400';
  assert.equal(
    linkedJob(ranged, ranged.bookings[0]).outputs.at(-1)?.quantity,
    0,
  );
  assert.deepEqual(
    data.bookings[0].deliverables.map((item) => item.id),
    selections.map((item) => item.id),
  );
  assert.equal(data.bookings[0].deliverables[0].name, '6 Reels');
  assert.deepEqual(
    data.documents.at(-1)?.deliverables,
    data.quotes[0].versions[1].deliverables,
  );
});

test('rebranding applies to new issues while historical document content stays intact', () => {
  const f = bookingFixture();
  const oldDocument = f.data().documents[0];
  oldDocument.studio.name = 'Shree Mukundam Capture';
  oldDocument.studio.contacts = 'Original issue-time contacts';
  const snapshot = structuredClone(oldDocument);
  f.command({
    type: 'settings.save',
    settings: {
      ...f.data().settings,
      name: studioBrand.name,
      contacts: studioContactText,
    },
  });
  const result = f.command({ type: 'bill.issue', id: f.booking });
  const issued = f
    .data()
    .documents.find((document) => document.id === result.id)!;
  assert.equal(issued.studio.name, 'Shree Capture');
  assert.match(issued.studio.contacts, /Jenil Gajera: \+91 63511 95084/);
  assert.deepEqual(
    f.data().documents.find((document) => document.id === snapshot.id),
    snapshot,
  );
});

test('new estimate writes reject invalid quantities and accept legacy omissions', () => {
  const { event } = bookingFixture();
  for (const [quantity, expected] of [
    [undefined, true],
    ['', true],
    ['2', true],
    ['0', false],
    ['-1', false],
    ['1.5', false],
  ] as const) {
    const result = commandSchema.safeParse({
      type: 'quote.save',
      client: { name: 'Fixture Client', phone: '', couple: '', address: '' },
      version: {
        events: [event],
        deliverables: ['Highlight Film'],
        deliverableSelections: [
          { id: uid(), kind: 'Highlight Film', quantity },
        ],
        price: 25000,
        extras: 0,
        discount: 0,
        terms: '',
        change: '',
      },
    });
    assert.equal(result.success, expected, String(quantity));
  }
});

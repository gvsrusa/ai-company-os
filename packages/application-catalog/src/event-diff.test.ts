import { describe, expect, it } from 'vitest';
import {
  affectedOperations,
  diffAsyncApi,
  diffEventSchemas,
  diffForProtocol,
  EVENT_DIFF_RULES_VERSION,
} from './index.js';
import { asyncApi2, asyncApi3, orderCreatedEvent } from './test-fixtures.js';

type Async = ReturnType<typeof asyncApi3>;
type Event = ReturnType<typeof orderCreatedEvent>;
const asyncWith = (fn: (d: Async) => void) => {
  const d = asyncApi3();
  fn(d);
  return d;
};
const eventWith = (fn: (d: Event) => void) => {
  const d = orderCreatedEvent();
  fn(d);
  return d;
};
const props = (d: Async) => d.components.schemas.Order.properties as Record<string, unknown>;
const payment = (d: Async) =>
  d.channels.paymentRequested.messages.PaymentRequested.payload as {
    required: string[];
    properties: Record<string, { type?: string; enum?: string[] }>;
  };
const rules = (r: ReturnType<typeof diffAsyncApi>) => r.findings.map((f) => f.rule);

describe('event schema diff aicos-event-diff@1 (LIF-011)', () => {
  it('identical contracts are compatible', () => {
    expect(diffAsyncApi(asyncApi3(), asyncApi3())).toEqual({
      compatibility: 'compatible',
      findings: [],
      rulesVersion: EVENT_DIFF_RULES_VERSION,
    });
    expect(diffEventSchemas(orderCreatedEvent(), orderCreatedEvent()).compatibility).toBe(
      'compatible',
    );
  });

  it('removing a field consumers read is breaking', () => {
    const r = diffEventSchemas(
      orderCreatedEvent(),
      eventWith((d) => {
        delete (d.properties as Partial<Event['properties']>).totalCents;
        d.required = ['id', 'status'];
      }),
    );
    expect(r.compatibility).toBe('breaking');
    expect(r.findings).toContainEqual(
      expect.objectContaining({
        rule: 'event-field-removed',
        location: 'EVENT orders.order-created payload.totalCents',
      }),
    );
  });

  it('changing a field type is breaking (through local $refs too)', () => {
    const r = diffEventSchemas(
      orderCreatedEvent(),
      eventWith((d) => {
        d.$defs.Customer.properties.id = { type: 'integer' } as never;
      }),
    );
    expect(r.compatibility).toBe('breaking');
    expect(r.findings[0]).toMatchObject({
      rule: 'event-field-type-changed',
      location: 'EVENT orders.order-created payload.customer.id',
    });
  });

  it('a field no longer guaranteed is breaking', () => {
    const r = diffEventSchemas(
      orderCreatedEvent(),
      eventWith((d) => {
        d.required = ['id', 'status'];
      }),
    );
    expect(rules(r)).toEqual(['event-field-optional']);
    expect(r.compatibility).toBe('breaking');
  });

  it('a new required field the producer must send is compatible for consumers', () => {
    const r = diffEventSchemas(
      orderCreatedEvent(),
      eventWith((d) => {
        (d.properties as Record<string, unknown>).currency = { type: 'string' };
        d.required = [...d.required, 'currency'];
        (d.properties as Record<string, unknown>).note = { type: 'string' };
      }),
    );
    expect(r.compatibility).toBe('compatible');
    expect(rules(r)).toEqual(['event-required-field-added', 'event-field-added']);
  });

  it('an enum widening is potentially breaking; a narrowing is compatible for readers', () => {
    const wider = diffEventSchemas(
      orderCreatedEvent(),
      eventWith((d) => {
        d.properties.status.enum = ['open', 'paid', 'refunded'];
      }),
    );
    expect(wider.compatibility).toBe('potentially_breaking');
    expect(wider.findings[0]).toMatchObject({ rule: 'event-enum-widened' });
    const unrestricted = diffEventSchemas(
      orderCreatedEvent(),
      eventWith((d) => {
        delete (d.properties.status as { enum?: string[] }).enum;
      }),
    );
    expect(unrestricted.compatibility).toBe('potentially_breaking');
    expect(
      diffEventSchemas(
        orderCreatedEvent(),
        eventWith((d) => {
          d.properties.status.enum = ['open'];
        }),
      ).compatibility,
    ).toBe('compatible');
  });

  it('composed or unknown constructs that change are unknown', () => {
    const r = diffEventSchemas(
      orderCreatedEvent(),
      eventWith((d) => {
        (d.properties as Record<string, unknown>).customer = {
          oneOf: [{ $ref: '#/$defs/Customer' }, { type: 'null' }],
        };
      }),
    );
    expect(r.compatibility).toBe('unknown');
    expect(rules(r)).toEqual(['event-composed-schema-changed']);
    const cond = diffEventSchemas(
      orderCreatedEvent(),
      eventWith((d) => {
        (d as Record<string, unknown>).if = { properties: { status: { const: 'paid' } } };
      }),
    );
    expect(cond.compatibility).toBe('unknown');
    expect(diffEventSchemas([], orderCreatedEvent()).compatibility).toBe('unknown');
  });

  it('renaming the event removes the granted operation (breaking)', () => {
    const r = diffEventSchemas(
      orderCreatedEvent(),
      eventWith((d) => {
        d.title = 'orders.placed';
      }),
    );
    expect(r.findings.map((f) => [f.rule, f.location])).toEqual([
      ['operation-removed', 'EVENT orders.order-created'],
      ['operation-added', 'EVENT orders.placed'],
    ]);
  });

  describe('AsyncAPI operations', () => {
    it('removing a SEND operation or one of its messages is breaking; adding one is info', () => {
      const r = diffAsyncApi(
        asyncApi3(),
        asyncWith((d) => {
          delete (d.operations as Partial<Async['operations']>).publishOrderCreated;
          (d.operations as Record<string, unknown>).sendShipped = {
            action: 'send',
            channel: { $ref: '#/channels/orderCreated' },
            messages: [],
          };
        }),
      );
      // The channel is still sent on (with no messages), so the message disappeared.
      expect(r.findings.map((f) => [f.rule, f.location])).toEqual([
        ['event-message-removed', 'SEND orders.created OrderCreated'],
      ]);
      const gone = diffAsyncApi(
        asyncApi3(),
        asyncWith((d) => {
          delete (d.operations as Partial<Async['operations']>).publishOrderCreated;
        }),
      );
      expect(gone.findings).toEqual([
        expect.objectContaining({ rule: 'operation-removed', location: 'SEND orders.created' }),
      ]);
    });

    it('a field removed from a sent message is breaking; a new message on the channel is potentially breaking', () => {
      const r = diffAsyncApi(
        asyncApi3(),
        asyncWith((d) => {
          delete props(d).totalCents;
          d.components.schemas.Order.required = ['id', 'status'];
        }),
      );
      expect(r.findings).toContainEqual(
        expect.objectContaining({
          rule: 'event-field-removed',
          location: 'SEND orders.created OrderCreated.totalCents',
        }),
      );
      const added = diffAsyncApi(
        asyncApi3(),
        asyncWith((d) => {
          (d.channels.orderCreated.messages as Record<string, unknown>).OrderAmended = {
            payload: { type: 'object' },
          };
        }),
      );
      expect(added.compatibility).toBe('potentially_breaking');
      expect(rules(added)).toEqual(['event-message-added']);
    });

    it('changing additionalProperties on a sent payload is unknown', () => {
      const r = diffAsyncApi(
        asyncApi3(),
        asyncWith((d) => {
          (d.components.schemas.Order as Record<string, unknown>).additionalProperties = true;
        }),
      );
      expect(r.compatibility).toBe('unknown');
    });

    it('for RECEIVE operations consumers are senders: new required fields and narrowed enums break them', () => {
      const required = diffAsyncApi(
        asyncApi3(),
        asyncWith((d) => {
          payment(d).properties.currency = { type: 'string' };
          payment(d).required.push('currency');
        }),
      );
      expect(required.findings).toEqual([
        expect.objectContaining({
          severity: 'breaking',
          rule: 'event-field-required',
          location: 'RECEIVE payments.requested PaymentRequested.currency',
        }),
      ]);
      const narrowed = diffAsyncApi(
        asyncApi3(),
        asyncWith((d) => {
          payment(d).properties.method!.enum = ['card'];
        }),
      );
      expect(rules(narrowed)).toEqual(['event-enum-narrowed']);
      expect(narrowed.compatibility).toBe('breaking');
      const widened = diffAsyncApi(
        asyncApi3(),
        asyncWith((d) => {
          payment(d).properties.method!.enum = ['card', 'invoice', 'wallet'];
          payment(d).required = ['orderId'];
        }),
      );
      expect(widened.compatibility).toBe('compatible');
    });

    it('2.x documents diff by the same rules', () => {
      const d = asyncApi2();
      delete (d.components.messages.OrderCreated.payload.properties as Record<string, unknown>)
        .totalCents;
      const r = diffAsyncApi(asyncApi2(), d);
      expect(r.findings).toEqual([
        expect.objectContaining({
          rule: 'event-field-removed',
          location: 'SEND orders.created OrderCreated.totalCents',
        }),
      ]);
    });
  });

  it('dispatches by protocol and names the operations a change affects', () => {
    const r = diffForProtocol(
      'asyncapi',
      asyncApi3(),
      asyncWith((d) => {
        delete props(d).totalCents;
      }),
    );
    expect(r.rulesVersion).toBe('aicos-event-diff@1');
    expect(
      affectedOperations(r.findings, ['SEND orders.created', 'RECEIVE payments.requested']),
    ).toEqual(['SEND orders.created']);
    expect(diffForProtocol('openapi', {}, {}).rulesVersion).toBe('aicos-openapi-diff@1');
  });
});

describe('hostile and edge-case schemas (fix round 1)', () => {
  const D = 'https://json-schema.org/draft/2020-12/schema';
  const ev = (extra: Record<string, unknown>) => ({
    $schema: D,
    title: 'e.x',
    type: 'object',
    ...extra,
  });

  it('self-referencing schemas are compared once per pair, not expanded exponentially', () => {
    const props: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) props[`p${i}`] = { $ref: '#' };
    const base = ev({ properties: props });
    const cand = ev({ properties: { ...props, p29: { type: 'string' } } });
    const t = Date.now();
    const r = diffEventSchemas(base, cand);
    expect(Date.now() - t).toBeLessThan(1000);
    expect(r.compatibility).toBe('breaking');
    expect(r.findings[0]).toMatchObject({ location: 'EVENT e.x payload.p29' });
    expect(diffEventSchemas(base, structuredClone(base)).compatibility).toBe('compatible');
  });

  it('a work budget turns an oversized comparison into unknown', () => {
    const props: Record<string, unknown> = {};
    for (let i = 0; i < 6000; i++)
      props[`p${i}`] = { type: 'object', properties: { x: { type: 'string' } } };
    const r = diffEventSchemas(
      ev({ properties: props }),
      ev({ properties: structuredClone(props) }),
    );
    expect(r.compatibility).toBe('unknown');
    expect(r.findings.map((f) => f.rule)).toEqual(['analysis-budget-exceeded']);
  });

  it('a composed schema whose $ref target changed is unknown, not compatible', () => {
    const doc = (t: string) =>
      ev({
        properties: { a: { oneOf: [{ $ref: '#/$defs/A' }] } },
        $defs: { A: { type: 'object', properties: { x: { type: t } } } },
      });
    expect(diffEventSchemas(doc('string'), doc('integer')).compatibility).toBe('unknown');
    expect(diffEventSchemas(doc('string'), doc('string')).compatibility).toBe('compatible');
  });

  it('schemas nested past the analysis depth are unknown, never compatible', () => {
    let b: Record<string, unknown> = { type: 'string' };
    let c: Record<string, unknown> = { type: 'string' };
    for (let i = 0; i < 40; i++) {
      b = { type: 'object', properties: { n: b } };
      c = { type: 'object', properties: { n: c } };
    }
    const r = diffEventSchemas(ev(b), ev(c));
    expect(r.compatibility).toBe('unknown');
    expect(r.findings.map((f) => f.rule)).toEqual(['analysis-depth-exceeded']);
  });

  it('prototype names are ordinary field names', () => {
    for (const name of ['toString', 'constructor', '__proto__']) {
      const base = JSON.parse(
        JSON.stringify(ev({ properties: { a: { type: 'string' } } })).replace(
          '"properties":{',
          `"properties":{"${name}":{"type":"string"},`,
        ),
      );
      const r = diffEventSchemas(base, ev({ properties: { a: { type: 'string' } } }));
      expect(r.findings.map((f) => [f.rule, f.location])).toEqual([
        ['event-field-removed', `EVENT e.x payload.${name}`],
      ]);
      // A field named like a prototype member is new, not "already there".
      const added = diffEventSchemas(ev({ properties: { a: { type: 'string' } } }), base);
      expect(added.findings.map((f) => f.rule)).toEqual(['event-field-added']);
    }
  });

  it('dropping a required name that has no property schema is breaking for readers', () => {
    const r = diffEventSchemas(ev({ required: ['x'] }), ev({}));
    expect(r.findings.map((f) => [f.rule, f.location])).toEqual([
      ['event-field-optional', 'EVENT e.x payload.x'],
    ]);
  });

  it('unnamed inline messages are keyed by content, not position', () => {
    const doc = (order: number[]) => {
      const d = asyncApi2() as unknown as {
        channels: Record<string, { publish?: { message: { oneOf: unknown[] } } }>;
      };
      const msgs = [
        { payload: { type: 'object', properties: { a: { type: 'string' } } } },
        { payload: { type: 'object', properties: { b: { type: 'string' } } } },
      ];
      d.channels['payments.requested']!.publish!.message = { oneOf: order.map((i) => msgs[i]) };
      return d;
    };
    expect(diffAsyncApi(doc([0, 1]), doc([1, 0])).compatibility).toBe('compatible');
  });
});

describe('memoised comparisons keep their verdict (fix round 2)', () => {
  const D = 'https://json-schema.org/draft/2020-12/schema';
  const ev = (extra: Record<string, unknown>) => ({
    $schema: D,
    title: 'e.x',
    type: 'object',
    ...extra,
  });

  it('a changed object-valued additionalProperties is never compatible', () => {
    const flat = diffEventSchemas(
      ev({ additionalProperties: { type: 'string' } }),
      ev({ additionalProperties: { type: 'integer' } }),
    );
    expect(flat.compatibility).toBe('unknown');
    const viaRef = (t: string) =>
      ev({ additionalProperties: { $ref: '#/$defs/X' }, $defs: { X: { type: t } } });
    expect(diffEventSchemas(viaRef('string'), viaRef('integer')).compatibility).toBe('unknown');
    const nested = (props: Record<string, unknown>) =>
      ev({
        properties: {
          m: { type: 'object', additionalProperties: { type: 'object', properties: props } },
        },
      });
    expect(diffEventSchemas(nested({ q: { type: 'string' } }), nested({})).compatibility).toBe(
      'unknown',
    );
    expect(diffEventSchemas(viaRef('string'), viaRef('string')).compatibility).toBe('compatible');
  });

  it('a cycle that changes deep inside a composed schema is not proven equal', () => {
    const doc = (t: string) =>
      ev({
        properties: { n: { $ref: '#/$defs/N' } },
        $defs: {
          N: {
            anyOf: [
              { type: 'null' },
              { type: 'object', properties: { next: { $ref: '#/$defs/N' }, v: { type: t } } },
            ],
          },
        },
      });
    expect(diffEventSchemas(doc('string'), doc('string')).compatibility).toBe('compatible');
    expect(diffEventSchemas(doc('string'), doc('integer')).compatibility).toBe('unknown');
  });

  it('a shared changed schema is reported at every location that reaches it', () => {
    const doc = (t: string) =>
      ev({
        properties: { a: { $ref: '#/$defs/X' }, b: { $ref: '#/$defs/X' } },
        $defs: { X: { type: 'object', properties: { v: { type: t } } } },
      });
    const r = diffEventSchemas(doc('string'), doc('integer'));
    expect(r.findings.map((f) => [f.rule, f.location])).toEqual([
      ['event-field-type-changed', 'EVENT e.x payload.a.v'],
      ['same-change-as', 'EVENT e.x payload.b'],
    ]);
    expect(r.findings[1]!.severity).toBe('breaking');
  });

  it('20,000-value enums and required lists diff in linear time', () => {
    const e1 = [...Array(20_000).keys()];
    const e2 = e1.map((x) => x + 20_000);
    const t = Date.now();
    const r = diffEventSchemas(
      ev({ properties: { a: { enum: e1 } }, required: e1.map((i) => `r${i}`) }),
      ev({ properties: { a: { enum: e2 } }, required: e1.map((i) => `s${i}`) }),
    );
    expect(Date.now() - t).toBeLessThan(1000);
    expect(r.compatibility).toBe('breaking');
    expect(r.findings.length).toBe(1000);
    expect(r.findings.at(-1)).toMatchObject({ rule: 'findings-truncated' });
  });

  it('composed schemas nested past the analysis depth report it', () => {
    let s: Record<string, unknown> = { type: 'string' };
    for (let i = 0; i < 20; i++) s = { oneOf: [s] };
    const r = diffEventSchemas(ev(s), ev(structuredClone(s)));
    expect(r.compatibility).toBe('unknown');
    expect(r.findings.map((f) => f.rule)).toContain('analysis-depth-exceeded');
  });
});

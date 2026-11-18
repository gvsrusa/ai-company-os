/** Contract documents shared by the protocol and event-diff unit tests. */
export const asyncApi3 = () => ({
  asyncapi: '3.0.0',
  info: { title: 'Order events', version: '1.0.0' },
  channels: {
    orderCreated: {
      address: 'orders.created',
      messages: {
        OrderCreated: { $ref: '#/components/messages/OrderCreated' },
      },
    },
    paymentRequested: {
      address: 'payments.requested',
      messages: {
        PaymentRequested: {
          payload: {
            type: 'object',
            required: ['orderId', 'amountCents'],
            properties: {
              orderId: { type: 'string' },
              amountCents: { type: 'integer' },
              method: { type: 'string', enum: ['card', 'invoice'] },
            },
          },
        },
      },
    },
  },
  operations: {
    publishOrderCreated: {
      action: 'send',
      channel: { $ref: '#/channels/orderCreated' },
      summary: 'An order was placed',
    },
    receivePaymentRequested: {
      action: 'receive',
      channel: { $ref: '#/channels/paymentRequested' },
    },
  },
  components: {
    messages: {
      OrderCreated: {
        name: 'OrderCreated',
        contentType: 'application/json',
        payload: { $ref: '#/components/schemas/Order' },
      },
    },
    schemas: {
      Order: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'totalCents', 'status'],
        properties: {
          id: { type: 'string' },
          totalCents: { type: 'integer' },
          status: { type: 'string', enum: ['open', 'paid'] },
          lines: {
            type: 'array',
            items: { type: 'object', properties: { sku: { type: 'string' } } },
          },
        },
      },
    },
  },
});

export const asyncApi2 = () => ({
  asyncapi: '2.6.0',
  info: { title: 'Order events (2.x)', version: '1.0.0' },
  channels: {
    'orders.created': {
      subscribe: {
        operationId: 'onOrderCreated',
        message: { $ref: '#/components/messages/OrderCreated' },
      },
    },
    'payments.requested': {
      publish: {
        message: {
          oneOf: [
            {
              name: 'PaymentRequested',
              payload: { type: 'object', properties: { orderId: { type: 'string' } } },
            },
          ],
        },
      },
    },
  },
  components: {
    messages: {
      OrderCreated: {
        name: 'OrderCreated',
        payload: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' }, totalCents: { type: 'integer' } },
        },
      },
    },
  },
});

export const orderCreatedEvent = () => ({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'orders.order-created',
  description: 'Emitted once when an order is placed.',
  type: 'object',
  required: ['id', 'totalCents', 'status'],
  properties: {
    id: { type: 'string' },
    totalCents: { type: 'integer' },
    status: { type: 'string', enum: ['open', 'paid'] },
    customer: { $ref: '#/$defs/Customer' },
  },
  $defs: {
    Customer: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
});

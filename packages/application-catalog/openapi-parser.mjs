import { validate } from '@readme/openapi-parser';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const doc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
try {
  const result = await validate(doc, {
    resolve: { external: false },
    validate: { errors: { colorize: false } },
  });
  const errors = (result.errors ?? []).slice(0, 20).map((error) => error.message);
  process.stdout.write(
    JSON.stringify(
      result.valid
        ? { ok: true }
        : {
            ok: false,
            errors: errors.length ? errors : ['invalid OpenAPI document'],
          },
    ),
  );
} catch (error) {
  if (!(error instanceof RangeError || error instanceof URIError)) throw error;
  process.stdout.write(
    JSON.stringify({
      ok: false,
      errors: ['contract could not be analysed: ' + error.message.slice(0, 200)],
    }),
  );
}

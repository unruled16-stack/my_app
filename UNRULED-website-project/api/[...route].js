import { buildApp } from '../server.js';

let appPromise;
export const config = { api: { bodyParser: false } };

export default async function handler(request, response) {
  appPromise ||= buildApp();
  const app = await appPromise;
  await app.ready();
  app.server.emit('request', request, response);
}

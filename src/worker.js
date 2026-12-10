import { convert } from './engine.js';

self.onmessage = (e) => {
  const { img, k, opts, id } = e.data;
  try {
    const res = convert(img, k, opts);
    self.postMessage({ id, res }, [res.removed.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String(err && err.stack || err) });
  }
};

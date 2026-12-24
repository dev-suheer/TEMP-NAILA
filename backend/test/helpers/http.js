export const callHandler = (handler, req) =>
  new Promise((resolve, reject) => {
    let statusCode = 200;
    const finish = (body) => resolve({ status: statusCode, body });
    const res = {
      status(code) {
        statusCode = code;
        return res;
      },
      json: finish,
      send: finish,
    };
    const next = (err) => {
      resolve({ status: err?.status || 500, body: { error: err?.message } });
    };
    Promise.resolve(handler(req, res, next)).catch(reject);
  });

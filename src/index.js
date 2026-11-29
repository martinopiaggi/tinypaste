import { configFromEnv, createHandler } from "./app.js";

export default {
  fetch(request, env) {
    return createHandler({ db: env.DB, config: configFromEnv(env) })(request);
  },
};

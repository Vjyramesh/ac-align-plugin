import { configuration } from './config.js';
import { Sessions } from './sessions.js';
import { createJiraService } from './jira.js';
import { createHandler, failure, responseHeaders } from './http.js';

export class JiraSessions {
  constructor(ctx, env) {
    const config = configuration(env);
    this.sessions = new Sessions(ctx.storage, config.encryptionKey);
    this.handle = createHandler(config, createJiraService(config, this.sessions));
  }

  async fetch(request) {
    return this.handle(request);
  }

  async alarm() {
    await this.sessions.prune(true);
  }
}

export default {
  async fetch(request, env) {
    let headers;
    try {
      const config = configuration(env);
      headers = responseHeaders(request, config);
      const id = env.JIRA_SESSIONS.idFromName('jira-sessions-v1');
      return await env.JIRA_SESSIONS.get(id).fetch(request);
    } catch (error) {
      return failure(error, headers);
    }
  },
};

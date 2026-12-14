export function jiraToolData(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('Jira returned an invalid tool response. Check Jira before attempting another creation.');
  }
  if (result.isError) {
    throw new Error('Jira rejected the operation. Check app authorization, project permissions, and required fields.');
  }
  let value = result.structuredContent;
  if (value === undefined) {
    const text = Array.isArray(result.content)
      ? result.content.filter((part) => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text).join('\n')
      : undefined;
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error('Jira returned an unrecognized response. Check Jira before attempting another creation.');
    }
  }
  // Atlassian v2 wraps successful tool payloads in a data envelope.
  const data = value && typeof value === 'object' && Object.hasOwn(value, 'data') ? value.data : value;
  if (value?.error === true || data?.error === true) {
    throw new Error('Jira rejected the operation. Check app authorization, project permissions, and required fields.');
  }
  return data;
}

export function findJiraCloudId(resources, expectedSite) {
  const sites = Array.isArray(resources) ? resources : resources?.resources;
  if (!Array.isArray(sites)) throw new Error('Jira returned an invalid site list.');
  const site = sites.find((item) => typeof item?.url === 'string'
    && item.url.replace(/\/$/, '') === expectedSite);
  if (!site) return undefined;
  const cloudId = site.cloudId ?? site.id;
  if (typeof cloudId !== 'string' || !cloudId.trim()) {
    throw new Error('Jira returned an invalid site cloud ID.');
  }
  return cloudId;
}

// Issue access for the Sandcastle agents. The sandbox has no Linear MCP, so
// this replaces `gh issue`. Needs LINEAR_API_KEY, no dependencies.
//
//   node .sandcastle/linear.mjs list                  open issues labelled `sandcastle`
//   node .sandcastle/linear.mjs view WEI-42           one issue with comments
//   node .sandcastle/linear.mjs comment WEI-42 "..."
//   node .sandcastle/linear.mjs close WEI-42 "..."    comment, then status Done
//
// Every command is limited to the project below: the Linear team also holds
// the issues of other repos.

const PROJECT = "Pinfinity";
const LABEL = "sandcastle";
const CLOSED = ["completed", "canceled", "duplicate"];

const FIELDS = `id identifier title description url
  state { name type }
  project { name }
  parent { identifier title }
  labels { nodes { name } }
  inverseRelations(first: 20) { nodes { type issue { identifier state { type } } } }
  comments(first: 50) { pageInfo { hasNextPage } nodes { body createdAt } }`;

async function linear(query, variables = {}) {
  const res = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: process.env.LINEAR_API_KEY,
    },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Linear HTTP ${res.status}: ${text.slice(0, 500)}`);
  const json = JSON.parse(text);
  if (json.errors) throw new Error(`Linear: ${JSON.stringify(json.errors).slice(0, 500)}`);
  return json.data;
}

function format(issue) {
  if (issue.comments.pageInfo.hasNextPage) {
    console.error(`${issue.identifier} has more than 50 comments, the rest is missing here`);
  }
  return {
    id: issue.identifier,
    title: issue.title,
    status: issue.state.name,
    url: issue.url,
    parent: issue.parent,
    labels: issue.labels.nodes.map((l) => l.name),
    // Open blockers only: a closed blocker no longer blocks.
    blockedBy: issue.inverseRelations.nodes
      .filter((r) => r.type === "blocks" && !CLOSED.includes(r.issue.state.type))
      .map((r) => r.issue.identifier),
    body: issue.description ?? "",
    comments: issue.comments.nodes
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((c) => c.body),
  };
}

async function list() {
  const issues = [];
  let after = null;
  do {
    const { issues: page } = await linear(
      `query($after: String, $filter: IssueFilter) {
        issues(first: 25, after: $after, filter: $filter) {
          pageInfo { hasNextPage endCursor }
          nodes { ${FIELDS} }
        }
      }`,
      {
        after,
        filter: {
          project: { name: { eq: PROJECT } },
          labels: { name: { eq: LABEL } },
          state: { type: { nin: CLOSED } },
        },
      },
    );
    issues.push(...page.nodes);
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return issues.map(format);
}

async function get(id) {
  const { issue } = await linear(`query($id: String!) { issue(id: $id) { ${FIELDS} } }`, { id });
  if (issue.project?.name !== PROJECT) {
    throw new Error(`${id} is not in the project ${PROJECT}`);
  }
  return issue;
}

async function comment(issue, body) {
  await linear(
    `mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`,
    { input: { issueId: issue.id, body } },
  );
}

async function close(issue) {
  const { issue: found } = await linear(
    `query($id: String!) { issue(id: $id) { team { states(first: 50) { nodes { id name } } } } }`,
    { id: issue.id },
  );
  const done = found.team.states.nodes.find((s) => s.name === "Done");
  if (!done) throw new Error("The Linear team has no status Done");
  await linear(
    `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`,
    { id: issue.id, input: { stateId: done.id } },
  );
}

async function main([command, id, body]) {
  if (!process.env.LINEAR_API_KEY) {
    throw new Error("LINEAR_API_KEY is missing, see .sandcastle/.env.example");
  }
  if (command === "list") {
    console.log(JSON.stringify(await list(), null, 2));
  } else if (command === "view" && id) {
    console.log(JSON.stringify(format(await get(id)), null, 2));
  } else if ((command === "comment" || command === "close") && id && body) {
    const issue = await get(id);
    await comment(issue, body);
    if (command === "close") await close(issue);
    console.log(`${id}: ${command} ok`);
  } else {
    throw new Error("Usage: linear.mjs list | view <ID> | comment <ID> <text> | close <ID> <text>");
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exit(1);
});

import { Type, type Static, type TSchema } from 'typebox';

import type {
  AgentCommandResponse,
  AgentCommandState,
  BackendHealthResponse,
  BackendLogQueryResponse,
  FileCreateDirectoryResult,
  FileCreateResult,
  FileDeleteResult,
  FileDocument,
  FileDuplicateResult,
  FileEntry,
  FileMoveResult,
  GitBranchesResponse,
  GitCommitResult,
  GitDiffResponse,
  GitSyncResult,
  PiAuthLoginState,
  PiAuthStatusResponse,
  SelectedRepo,
  SessionResponse,
  WorkspaceCloneResult,
  WorkspaceEntry,
} from './contracts.js';

/*
 * The JSON API as one table. Backend routes register against these keys and validate
 * input with the schemas below; the frontend client calls the same keys, so URLs,
 * inputs and responses are checked at compile time on both sides.
 *
 * Input is the JSON body for POST/PUT and the query string for GET/DELETE.
 * Frontend code must import from this module with `import type` only, so the
 * schemas stay out of the client bundle.
 */

// minLength alone accepts whitespace-only strings; the pattern requires one visible character.
const NonBlank = Type.String({ minLength: 1, pattern: '\\S' });
const OptionalPath = Type.Optional(Type.String());
const RequiredPath = Type.Object({ path: Type.String({ minLength: 1 }) });
const ThinkingLevel = Type.Union([
  Type.Literal('off'),
  Type.Literal('minimal'),
  Type.Literal('low'),
  Type.Literal('medium'),
  Type.Literal('high'),
  Type.Literal('xhigh'),
]);
const QueueMode = Type.Union([Type.Literal('all'), Type.Literal('one-at-a-time')]);
const command = <C extends string, P extends Record<string, TSchema>>(name: C, props: P) =>
  Type.Object({ command: Type.Literal(name), ...props });

const AgentCommandRequestSchema = Type.Union([
  command('set-model', { provider: Type.String(), modelId: Type.String() }),
  command('set-thinking', { level: ThinkingLevel }),
  command('set-auto-compact', { enabled: Type.Boolean() }),
  command('set-steering-mode', { mode: QueueMode }),
  command('set-follow-up-mode', { mode: QueueMode }),
  command('set-auto-retry', { enabled: Type.Boolean() }),
  command('abort-retry', {}),
  command('compact', { customInstructions: Type.Optional(Type.String()) }),
  command('run-bash', {
    commandText: Type.String(),
    excludeFromContext: Type.Optional(Type.Boolean()),
  }),
  command('abort-bash', {}),
  command('set-session-name', { name: Type.String() }),
  command('export-session', {
    format: Type.Union([Type.Literal('html'), Type.Literal('jsonl')]),
    outputPath: Type.Optional(Type.String()),
  }),
  command('new-session', {}),
  command('resume-session', { sessionPath: Type.String() }),
  command('navigate-tree', { entryId: Type.String() }),
  command('fork-session', { entryId: Type.String() }),
]);

const PiAuthOAuthStartSchema = Type.Object({
  provider: NonBlank,
  method: Type.Optional(Type.Union([Type.Literal('device_code'), Type.Literal('browser')])),
});
const PiAuthOAuthResponseSchema = Type.Object({
  id: Type.String(),
  promptId: Type.String(),
  answer: Type.String({ maxLength: 16_384 }),
});
const PiAuthLoginTokenSchema = Type.Object({ provider: NonBlank, token: NonBlank });
const PiAuthLogoutSchema = Type.Object({ provider: NonBlank });
const WorkspaceCloneSchema = Type.Object({
  remoteUrl: NonBlank,
  destinationPath: Type.Optional(Type.String()),
});
const GitHunkActionSchema = Type.Object({
  diff: Type.String(),
  action: Type.Union([Type.Literal('stage'), Type.Literal('unstage'), Type.Literal('revert')]),
});
const MoveSchema = Type.Object({ fromPath: Type.String(), toPath: Type.String() });

export const apiInputSchemas = {
  'POST /api/auth/login': Type.Object({ password: Type.String() }),
  'POST /api/pi/auth/oauth': PiAuthOAuthStartSchema,
  'POST /api/pi/auth/oauth/respond': PiAuthOAuthResponseSchema,
  'POST /api/pi/auth/oauth/cancel': Type.Object({ id: Type.String() }),
  'POST /api/pi/auth/login-token': PiAuthLoginTokenSchema,
  'POST /api/pi/auth/logout': PiAuthLogoutSchema,
  'GET /api/workspaces/browse': Type.Object({ path: OptionalPath }),
  'POST /api/workspaces/select': Type.Object({ path: Type.String() }),
  'POST /api/workspaces/clone': WorkspaceCloneSchema,
  'GET /api/files/browse': Type.Object({ path: OptionalPath }),
  'GET /api/files/content': RequiredPath,
  'POST /api/files/write': Type.Object({ path: Type.String(), content: Type.String() }),
  'POST /api/files/create': Type.Object({
    path: Type.String(),
    content: Type.Optional(Type.String()),
  }),
  'POST /api/files/create-directory': Type.Object({ path: Type.String() }),
  'POST /api/files/duplicate': Type.Object({
    sourcePath: Type.String(),
    targetPath: Type.String(),
  }),
  'POST /api/files/move': MoveSchema,
  'POST /api/files/rename': MoveSchema,
  'POST /api/files/delete': Type.Object({ path: Type.String() }),
  'POST /api/git/commit': Type.Object({ message: NonBlank }),
  'POST /api/git/branch/switch': Type.Object({ name: NonBlank }),
  'POST /api/git/branch/create': Type.Object({ name: NonBlank }),
  'POST /api/git/hunk': GitHunkActionSchema,
  'GET /api/logs': Type.Object({
    limit: Type.Optional(Type.Integer({ minimum: 1 })),
    beforeSeq: Type.Optional(Type.Integer({ minimum: 1 })),
    level: Type.Optional(
      Type.Union([
        Type.Literal('debug'),
        Type.Literal('info'),
        Type.Literal('warn'),
        Type.Literal('error'),
      ]),
    ),
    source: Type.Optional(Type.String({ minLength: 1 })),
    search: Type.Optional(Type.String({ minLength: 1 })),
  }),
  'POST /api/agent/command': AgentCommandRequestSchema,
  'POST /api/agent/prompt': Type.Object({ prompt: Type.String() }),
} satisfies Partial<Record<ApiRoute, TSchema>>;

type ApiOk = { ok: true };
type ProviderAuthResult = { ok: true; provider: string; configured: boolean };

export type ApiResponses = {
  'GET /api/health': BackendHealthResponse;
  'GET /api/auth/session': SessionResponse;
  'POST /api/auth/login': SessionResponse;
  'POST /api/auth/logout': { authenticated: false };
  'GET /api/pi/auth/status': PiAuthStatusResponse;
  'GET /api/pi/auth/oauth': { login: PiAuthLoginState | null };
  'POST /api/pi/auth/oauth': PiAuthLoginState;
  'POST /api/pi/auth/oauth/respond': ApiOk;
  'POST /api/pi/auth/oauth/cancel': PiAuthLoginState;
  'POST /api/pi/auth/login-token': ProviderAuthResult;
  'POST /api/pi/auth/logout': ProviderAuthResult;
  'GET /api/workspaces/browse': {
    currentPath: string;
    entries: WorkspaceEntry[];
    currentRepo: SelectedRepo | null;
  };
  'POST /api/workspaces/select': { repo: SelectedRepo };
  'POST /api/workspaces/clone': WorkspaceCloneResult;
  'GET /api/files/browse': { currentPath: string; entries: FileEntry[] };
  'GET /api/files/content': FileDocument;
  'POST /api/files/write': ApiOk;
  'POST /api/files/create': FileCreateResult;
  'POST /api/files/create-directory': FileCreateDirectoryResult;
  'POST /api/files/duplicate': FileDuplicateResult;
  'POST /api/files/move': FileMoveResult;
  'POST /api/files/rename': FileMoveResult;
  'POST /api/files/delete': FileDeleteResult;
  'GET /api/git/diff': GitDiffResponse;
  'POST /api/git/commit': GitCommitResult;
  'POST /api/git/pull': GitSyncResult;
  'POST /api/git/push': GitSyncResult;
  'GET /api/git/branches': GitBranchesResponse;
  'POST /api/git/branch/switch': ApiOk;
  'POST /api/git/branch/create': ApiOk;
  'POST /api/git/hunk': ApiOk;
  'POST /api/git/stage-all': ApiOk;
  'POST /api/git/unstage-all': ApiOk;
  'GET /api/logs': BackendLogQueryResponse;
  'DELETE /api/logs': void;
  'GET /api/agent/command-state': AgentCommandState;
  'POST /api/agent/command': AgentCommandResponse;
  'POST /api/agent/prompt': { accepted: true };
  'POST /api/agent/abort': ApiOk;
  'POST /api/agent/new-session': ApiOk;
};

export type ApiRoute = keyof ApiResponses;
export type ApiResponse<R extends ApiRoute> = ApiResponses[R];
export type ApiInput<R extends ApiRoute> = R extends keyof typeof apiInputSchemas
  ? Static<(typeof apiInputSchemas)[R]>
  : undefined;

export type AgentCommandRequest = Static<typeof AgentCommandRequestSchema>;
export type PiAuthOAuthStartRequest = Static<typeof PiAuthOAuthStartSchema>;
export type PiAuthOAuthResponseRequest = Static<typeof PiAuthOAuthResponseSchema>;
export type PiAuthLoginTokenRequest = Static<typeof PiAuthLoginTokenSchema>;
export type PiAuthLogoutRequest = Static<typeof PiAuthLogoutSchema>;
export type WorkspaceCloneRequest = Static<typeof WorkspaceCloneSchema>;
export type GitHunkActionRequest = Static<typeof GitHunkActionSchema>;

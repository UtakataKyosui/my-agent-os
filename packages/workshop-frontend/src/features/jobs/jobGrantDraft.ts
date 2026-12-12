import type { JobAccess } from '@gadgets/workshop-shared/gatekeeper'
import type { JobGrantRequest, JobServerDefinition, WorkpieceId } from '@gadgets/workshop-shared/api'

/** What the approver has filled in for one service of a role's definition. */
export type GrantDraft = {
  /** The connection standing for the service, or null when the job gets none. */
  connectionId: WorkpieceId | null
  access: JobAccess
  /** Comma-separated tool names; empty means any tool the access allows. */
  tools: string
  /** The argument a resource rule limits; empty means no rule. */
  argument: string
  /** Comma-separated values the argument may have. */
  values: string
}

export const emptyGrantDraft = (): GrantDraft => ({
  connectionId: null,
  access: 'read',
  tools: '',
  argument: '',
  values: '',
})

const splitList = (text: string): string[] =>
  [...new Set(text.split(',').map(item => item.trim()).filter(item => item !== ''))]

/**
 * The grants a draft asks for, one per service that was given a connection. The server decides
 * whether they are allowed; this only shapes the request.
 */
export const grantRequests = (
  servers: readonly JobServerDefinition[],
  drafts: readonly GrantDraft[],
): JobGrantRequest[] =>
  servers.flatMap((server, index): JobGrantRequest[] => {
    const draft = drafts[index]
    if (!draft || draft.connectionId === null) return []
    const tools = splitList(draft.tools)
    const values = splitList(draft.values)
    const argument = draft.argument.trim()
    return [{
      server: server.server,
      connectionId: draft.connectionId,
      access: draft.access,
      ...(tools.length > 0 ? { tools } : {}),
      ...(argument !== '' && values.length > 0 ? { resources: [{ argument, values }] } : {}),
    }]
  })

/** Why a write grant in `drafts` cannot be sent yet, or undefined when none is incomplete. */
export const incompleteWriteGrant = (
  servers: readonly JobServerDefinition[],
  drafts: readonly GrantDraft[],
): string | undefined => {
  for (const [index, server] of servers.entries()) {
    const draft = drafts[index]
    if (!draft || draft.connectionId === null || draft.access !== 'write') continue
    if (splitList(draft.tools).length === 0 ||
        draft.argument.trim() === '' || splitList(draft.values).length === 0) {
      return `${server.server}: a write needs the tools it may call and the argument values it is limited to.`
    }
  }
  return undefined
}

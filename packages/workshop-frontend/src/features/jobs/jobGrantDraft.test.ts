import { describe, expect, it } from 'vitest'
import type { JobServerDefinition } from '@gadgets/workshop-shared/api'
import { emptyGrantDraft, grantRequests, incompleteWriteGrant } from './jobGrantDraft'

const SERVERS: JobServerDefinition[] = [
  { server: 'GitHub', maxAccess: 'read', operations: 'read', targets: 'repos' },
  { server: 'Pencil', maxAccess: 'write', operations: 'edit', targets: 'files' },
]

describe('grantRequests', () => {
  it('asks for nothing on a service that was given no connection', () => {
    expect(grantRequests(SERVERS, [emptyGrantDraft(), emptyGrantDraft()])).toEqual([])
  })

  it('carries the tools and the one resource rule, trimmed and without repeats', () => {
    const drafts = [
      { connectionId: 4, access: 'read' as const, tools: ' get_issue, get_issue ,list_issues', argument: ' repo ', values: 'acme/app, acme/web' },
      emptyGrantDraft(),
    ]
    expect(grantRequests(SERVERS, drafts)).toEqual([{
      server: 'GitHub', connectionId: 4, access: 'read',
      tools: ['get_issue', 'list_issues'],
      resources: [{ argument: 'repo', values: ['acme/app', 'acme/web'] }],
    }])
  })

  it('sends no rule when the argument or its values are missing, so the server decides', () => {
    const drafts = [
      { connectionId: 4, access: 'read' as const, tools: '', argument: 'repo', values: '' },
      emptyGrantDraft(),
    ]
    expect(grantRequests(SERVERS, drafts)).toEqual([
      { server: 'GitHub', connectionId: 4, access: 'read' },
    ])
  })
})

describe('incompleteWriteGrant', () => {
  const write = (fields: Partial<ReturnType<typeof emptyGrantDraft>>) =>
    [emptyGrantDraft(), { ...emptyGrantDraft(), connectionId: 9, access: 'write' as const, ...fields }]

  it.each([
    { tools: '', argument: 'file', values: 'a.pen' },
    { tools: 'edit', argument: '', values: 'a.pen' },
    { tools: 'edit', argument: 'file', values: '' },
  ])('names a write that lacks its tools or its limits: %o', fields => {
    expect(incompleteWriteGrant(SERVERS, write(fields))).toContain('Pencil')
  })

  it('accepts a write that has both, and a read that has neither', () => {
    expect(incompleteWriteGrant(SERVERS, write({ tools: 'edit', argument: 'file', values: 'a.pen' }))).toBeUndefined()
    expect(incompleteWriteGrant(SERVERS, [{ ...emptyGrantDraft(), connectionId: 4 }, emptyGrantDraft()])).toBeUndefined()
  })
})

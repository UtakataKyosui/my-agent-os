// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { JobDefinition, JobProposal, JobRoleId, Overseer } from '@gadgets/workshop-shared/api'
import { JobDialog } from './JobDialog'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const definition = (role: JobRoleId, title: string): JobDefinition => ({
  role,
  title,
  jobKind: `${title} job`,
  summary: `${title} summary`,
  inputGuide: `Give the ${title} job its input.`,
  steps: ['one', 'two', 'three', 'four'],
  skills: [{ id: `${role}-skill`, purpose: `${title} skill purpose` }],
  servers: [{ server: 'GitHub', maxAccess: 'read', operations: `${title} operations`, targets: `${title} targets` }],
  codeChange: false,
  workTargets: `${title} work targets`,
  deliverables: [`${title} deliverable`],
})

const DEFINITIONS = [definition('requirements', 'Requirements'), definition('review', 'Inspection')]

const proposalFor = (role: JobRoleId, overrides: Partial<JobProposal> = {}): JobProposal => {
  const defined = DEFINITIONS.find(candidate => candidate.role === role)!
  return {
    jobId: `job-${role}`,
    role,
    state: 'proposed',
    definition: defined,
    grants: [],
    skills: [{ id: `${role}-skill`, purpose: defined.skills[0]!.purpose, resolved: true }],
    blockers: [],
    digest: `digest-${role}`,
    ...overrides,
  }
}

const button = (name: string) => {
  const element = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
    .find(b => b.textContent === name)
  if (!element) throw new Error(`No button ${name}`)
  return element
}
const maybeButton = (name: string) =>
  Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === name)
const click = (element: HTMLElement) => act(async () => { element.click() })
const text = () => document.body.textContent ?? ''

describe('JobDialog', () => {
  let root: Root | undefined

  afterEach(() => {
    act(() => root?.unmount())
    document.body.innerHTML = ''
  })

  const render = async (overrides: Partial<Record<keyof Overseer, unknown>> = {}) => {
    const overseer = {
      listJobDefinitions: vi.fn<Overseer['listJobDefinitions']>(async () => DEFINITIONS),
      listJobConnections: vi.fn<Overseer['listJobConnections']>(async () => []),
      proposeJob: vi.fn<Overseer['proposeJob']>(async role => proposalFor(role)),
      approveJob: vi.fn<Overseer['approveJob']>(async jobId =>
        proposalFor(jobId.replace('job-', '') as JobRoleId, { state: 'approved' })),
      revokeJob: vi.fn<Overseer['revokeJob']>(async jobId =>
        proposalFor(jobId.replace('job-', '') as JobRoleId, { state: 'revoked' })),
      startJob: vi.fn<Overseer['startJob']>(async () => 7),
      ...overrides,
    }
    const onStarted = vi.fn<(chatId: number) => void>()
    const container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => root!.render(
      <JobDialog
        overseer={overseer as unknown as RpcStub<Overseer>}
        modelId={null}
        mode="review"
        onClose={() => {}}
        onStarted={onStarted}
      />,
    ))
    return { overseer, onStarted }
  }

  it('shows what the server fixed before an approval is possible, and approves that digest', async () => {
    const { overseer } = await render()
    expect(button('Review').disabled).toBe(true)

    await click(button('Requirements'))
    await click(button('Review'))

    expect(text()).toContain('Requirements operations')
    expect(text()).toContain('Requirements targets')
    expect(text()).toContain('requirements-skill')
    expect(text()).toContain('Requirements deliverable')
    await click(button('Approve this job'))
    expect(overseer.approveJob).toHaveBeenCalledWith('job-requirements', 'digest-requirements')
  })

  it('drops the proposal when the role changes, and ignores a proposal that arrives late', async () => {
    let release!: (proposal: JobProposal) => void
    const late = new Promise<JobProposal>(resolve => { release = resolve })
    const proposeJob = vi.fn<Overseer['proposeJob']>(async role => role === 'requirements' ? late : proposalFor(role))
    await render({ proposeJob })

    await click(button('Requirements'))
    await click(button('Review'))
    await click(button('Inspection'))
    await act(async () => { release(proposalFor('requirements')) })

    expect(text()).not.toContain('Requirements operations')
    expect(maybeButton('Approve this job')).toBeUndefined()
  })

  it('shows the refusal reason and offers no approval after a refusal', async () => {
    const proposeJob = vi.fn<Overseer['proposeJob']>(async () => {
      throw new Error('Connection 3 is not an MCP connection.')
    })
    await render({ proposeJob })
    await click(button('Requirements'))
    await click(button('Review'))

    expect(document.body.querySelector('[role="alert"]')?.textContent)
      .toBe('Connection 3 is not an MCP connection.')
    expect(maybeButton('Approve this job')).toBeUndefined()
  })

  it('does not let a proposal with blockers be approved', async () => {
    const proposeJob = vi.fn<Overseer['proposeJob']>(async role =>
      proposalFor(role, { blockers: ['The standard skill "review-skill" is not available.'] }))
    await render({ proposeJob })
    await click(button('Inspection'))
    await click(button('Review'))

    expect(text()).toContain('Cannot be approved yet')
    expect(button('Approve this job').disabled).toBe(true)
  })

  it('keeps an approved job on screen when it fails to start, and starts it again', async () => {
    const startJob = vi.fn<Overseer['startJob']>()
      .mockRejectedValueOnce(new Error('The standard skill "requirements-skill" is not available.'))
      .mockResolvedValueOnce(7)
    const { overseer, onStarted } = await render({ startJob })
    await click(button('Requirements'))
    await click(button('Review'))
    await click(button('Approve this job'))
    const input = document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="Job input"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Triage issue 3')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })

    await click(button('Start'))
    expect(document.body.querySelector('[role="alert"]')?.textContent)
      .toBe('The standard skill "requirements-skill" is not available.')
    expect(overseer.revokeJob).not.toHaveBeenCalled()

    await click(button('Start'))
    expect(onStarted).toHaveBeenCalledWith(7)
  })

  it('revokes an approved job that is abandoned by changing the role', async () => {
    const { overseer } = await render()
    await click(button('Requirements'))
    await click(button('Review'))
    await click(button('Approve this job'))
    expect(button('Start').disabled).toBe(true)

    await click(button('Inspection'))

    expect(overseer.revokeJob).toHaveBeenCalledWith('job-requirements')
    expect(maybeButton('Start')).toBeUndefined()
  })
})

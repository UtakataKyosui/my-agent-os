import { useEffect, useRef, useState } from 'react'
import { Dialog, Select } from '@cloudflare/kumo'
import { X } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import type {
  ChatMode, JobConnection, JobDefinition, JobProposal, JobRoleId, Overseer,
} from '@gadgets/workshop-shared/api'
import { WorkshopButton, WorkshopIconButton, WorkshopInput, WorkshopInputArea } from '../../components/WorkshopControls'
import { logRpcFailure, rpcFailureDescription } from '../../rpcErrors'
import { JobProposalView } from './JobProposalView'
import { emptyGrantDraft, grantRequests, incompleteWriteGrant, type GrantDraft } from './jobGrantDraft'

type JobDialogProps = {
  overseer: RpcStub<Overseer>
  /** The job to continue from. The new job gets a reference to its deliverables and no authority. */
  handoffFrom?: string
  /** The model and mode the job's chat starts with. */
  modelId: string | null
  mode: ChatMode
  onClose: () => void
  onStarted: (chatId: number) => void
}

type Catalog = { definitions: JobDefinition[]; connections: JobConnection[] }

const NOT_GRANTED = 'none'

const failureText = (err: unknown): string =>
  rpcFailureDescription(err) ?? 'The server could not be reached. Try again.'

/**
 * Starts a job: choose a role, choose which connection stands for each service, read what the
 * server fixed for it, approve exactly that, then give it its input. Changing the role or any
 * grant drops the proposal being shown, so an approval always follows a proposal that was read.
 * Mount it while it should be open.
 */
export const JobDialog = ({
  overseer, handoffFrom, modelId, mode, onClose, onStarted,
}: JobDialogProps) => {
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [role, setRole] = useState<JobRoleId | null>(null)
  const [drafts, setDrafts] = useState<GrantDraft[]>([])
  const [proposal, setProposal] = useState<JobProposal | null>(null)
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // A proposal or approval that comes back after the role or a grant changed is no longer the
  // one on screen and is dropped.
  const epoch = useRef(0)

  useEffect(() => {
    let cancelled = false
    Promise.all([overseer.listJobDefinitions(), overseer.listJobConnections()]).then(
      ([definitions, connections]) => {
        if (!cancelled) setCatalog({ definitions, connections })
      },
      err => {
        logRpcFailure('Failed to load the job definitions:', err)
        if (!cancelled) setError(failureText(err))
      },
    )
    return () => { cancelled = true }
  }, [overseer])

  const definition = catalog?.definitions.find(candidate => candidate.role === role)

  // An approved job that never gets a chat holds no authority, but it should not stay approved.
  const revokeUnstarted = () => {
    if (proposal?.state === 'approved') {
      overseer.revokeJob(proposal.jobId).catch(err => logRpcFailure('Failed to revoke the job:', err))
    }
  }

  const close = () => {
    revokeUnstarted()
    onClose()
  }

  const discardProposal = () => {
    revokeUnstarted()
    epoch.current++
    setProposal(null)
    setError(null)
    setBusy(false)
  }

  const chooseRole = (next: JobRoleId) => {
    if (next === role) return
    discardProposal()
    setRole(next)
    setDrafts(catalog!.definitions.find(candidate => candidate.role === next)!.servers.map(emptyGrantDraft))
  }

  const editDraft = (index: number, change: Partial<GrantDraft>) => {
    discardProposal()
    setDrafts(drafts.map((draft, i) => i === index ? { ...draft, ...change } : draft))
  }

  const run = async (action: () => Promise<void>, site: string) => {
    const mine = ++epoch.current
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (err) {
      logRpcFailure(`Failed to ${site}:`, err)
      if (mine === epoch.current) {
        setError(failureText(err))
        // A failed start leaves the job approved and on screen, so it can be started again or
        // abandoned, and an abandoned one is revoked.
        if (site !== 'start the job') setProposal(null)
      }
    } finally {
      if (mine === epoch.current) setBusy(false)
    }
  }

  const propose = () => run(async () => {
    const mine = epoch.current
    const next = await overseer.proposeJob(role!, {
      grants: grantRequests(definition!.servers, drafts),
      ...(handoffFrom ? { handoffFrom } : {}),
    })
    if (mine === epoch.current) setProposal(next)
  }, 'propose the job')

  const approve = () => run(async () => {
    const mine = epoch.current
    const approved = await overseer.approveJob(proposal!.jobId, proposal!.digest)
    if (mine === epoch.current) setProposal(approved)
  }, 'approve the job')

  const start = () => run(async () => {
    const chatId = await overseer.startJob(proposal!.jobId, input, modelId, mode)
    onStarted(chatId)
  }, 'start the job')

  const incomplete = definition && incompleteWriteGrant(definition.servers, drafts)

  return (
    <Dialog.Root open onOpenChange={nextOpen => { if (!nextOpen) close() }}>
      <Dialog className="!z-[1000] flex max-h-[85vh] flex-col p-0 sm:w-[560px]" size="lg">
        <div className="flex items-start justify-between gap-4 border-b border-kumo-line px-5 py-4">
          <div className="min-w-0">
            <Dialog.Title className="text-[15px] leading-5 font-medium tracking-[-0.3px] text-kumo-default">
              {handoffFrom ? 'Hand off to a new job' : 'Start a job'}
            </Dialog.Title>
            <Dialog.Description className="mt-1 text-[12px] leading-4 text-kumo-subtle">
              {handoffFrom
                ? 'The new job gets a reference to the earlier deliverables. It has no connection, grant or approval of its own until you give them.'
                : 'A job runs with only what you approve here, for a limited time.'}
            </Dialog.Description>
          </div>
          <Dialog.Close
            render={props => (
              <WorkshopIconButton {...props} className="!h-7 !w-7" aria-label="Close">
                <X size={16} />
              </WorkshopIconButton>
            )}
          />
        </div>

        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-5 py-4">
          {catalog && (
            <div role="radiogroup" aria-label="Role" className="flex flex-wrap gap-2">
              {catalog.definitions.map(candidate => (
                <WorkshopButton
                  key={candidate.role}
                  role="radio"
                  aria-checked={candidate.role === role}
                  tone={candidate.role === role ? 'primary' : 'secondary'}
                  onClick={() => chooseRole(candidate.role)}
                >
                  {candidate.title}
                </WorkshopButton>
              ))}
            </div>
          )}

          {definition && !proposal && (
            <div className="space-y-3">
              <div className="text-[12px] leading-[18px] text-kumo-subtle">{definition.summary}</div>
              {definition.servers.map((server, index) => {
                const draft = drafts[index]!
                return (
                  <fieldset key={server.server} className="m-0 space-y-2 rounded-lg border border-kumo-line p-3">
                    <legend className="px-1 text-[12px] font-medium text-kumo-default">{server.server}</legend>
                    <Select
                      label={`Connection for ${server.server}`}
                      className="w-full text-sm"
                      value={draft.connectionId === null ? NOT_GRANTED : String(draft.connectionId)}
                      onValueChange={value => editDraft(index, {
                        connectionId: value === NOT_GRANTED ? null : Number(value),
                      })}
                      renderValue={value => value === NOT_GRANTED
                        ? 'Not granted'
                        : catalog!.connections.find(c => String(c.connectionId) === value)?.title ?? String(value)}
                    >
                      <Select.Option value={NOT_GRANTED}>Not granted</Select.Option>
                      {catalog!.connections.map(connection => (
                        <Select.Option key={connection.connectionId} value={String(connection.connectionId)}>
                          {connection.title}
                        </Select.Option>
                      ))}
                    </Select>
                    {draft.connectionId !== null && (
                      <>
                        {server.maxAccess === 'write' && (
                          <Select
                            label="Access"
                            className="w-full text-sm"
                            value={draft.access}
                            onValueChange={value => editDraft(index, { access: value as GrantDraft['access'] })}
                            renderValue={value => String(value)}
                          >
                            <Select.Option value="read">read</Select.Option>
                            <Select.Option value="write">write</Select.Option>
                          </Select>
                        )}
                        <WorkshopInput
                          label="Only these tools (comma-separated)"
                          value={draft.tools}
                          onChange={event => editDraft(index, { tools: event.target.value })}
                        />
                        <div className="grid grid-cols-2 gap-2">
                          <WorkshopInput
                            label="Limit by argument"
                            value={draft.argument}
                            onChange={event => editDraft(index, { argument: event.target.value })}
                          />
                          <WorkshopInput
                            label="Allowed values (comma-separated)"
                            value={draft.values}
                            onChange={event => editDraft(index, { values: event.target.value })}
                          />
                        </div>
                      </>
                    )}
                  </fieldset>
                )
              })}
              {incomplete && <div role="alert" className="text-[12px] text-kumo-danger">{incomplete}</div>}
            </div>
          )}

          {proposal && <JobProposalView proposal={proposal} />}

          {proposal?.state === 'approved' && (
            <div className="space-y-1">
              <div className="text-[12px] leading-[18px] text-kumo-subtle">{proposal.definition.inputGuide}</div>
              <WorkshopInputArea
                aria-label="Job input"
                rows={4}
                value={input}
                onChange={event => setInput(event.target.value)}
              />
            </div>
          )}

          {error && <div role="alert" className="text-[12px] leading-[18px] text-kumo-danger">{error}</div>}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-kumo-line px-5 py-3">
          <WorkshopButton onClick={close}>Cancel</WorkshopButton>
          {!proposal && (
            <WorkshopButton
              tone="primary"
              disabled={!definition || busy || incomplete !== undefined}
              onClick={propose}
            >
              Review
            </WorkshopButton>
          )}
          {proposal?.state === 'proposed' && (
            <WorkshopButton
              tone="primary"
              disabled={busy || proposal.blockers.length > 0}
              onClick={approve}
            >
              Approve this job
            </WorkshopButton>
          )}
          {proposal?.state === 'approved' && (
            <WorkshopButton tone="primary" disabled={busy || input.trim() === ''} onClick={start}>
              Start
            </WorkshopButton>
          )}
        </div>
      </Dialog>
    </Dialog.Root>
  )
}

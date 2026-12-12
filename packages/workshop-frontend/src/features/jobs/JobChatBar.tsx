import { useEffect, useState } from 'react'
import type { RpcStub } from 'capnweb'
import type { ChatMode, JobProposal, Overseer } from '@gadgets/workshop-shared/api'
import { WorkshopButton } from '../../components/WorkshopControls'
import { logRpcFailure, rpcFailureDescription } from '../../rpcErrors'
import { JobDialog } from './JobDialog'

type JobChatBarProps = {
  overseer: RpcStub<Overseer>
  chatId: number
  modelId: string | null
  mode: ChatMode
  onNavigateToChat: (chatId: number) => void
}

type Loaded =
  | { chatId: number; job: JobProposal | null }
  | { chatId: number; error: string }

const stateText = (job: JobProposal): string => {
  switch (job.state) {
    case 'approved':
      return job.expiresAt ? `approved until ${job.expiresAt.toLocaleString()}` : 'approved'
    case 'revoked': return 'revoked, so it has no access'
    case 'expired': return 'expired, so it has no access'
    case 'proposed': return 'not approved'
  }
}

/**
 * The job a chat runs, when it runs one: its role, whether its approval still stands, and the
 * ways to end it or to hand its deliverables to the next job. Shows nothing for an ordinary chat.
 * Key it by chat so a new chat never shows the previous chat's job.
 */
export const JobChatBar = ({ overseer, chatId, modelId, mode, onNavigateToChat }: JobChatBarProps) => {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [handingOff, setHandingOff] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    overseer.getChatJob(chatId).then(
      job => { if (!cancelled) setLoaded({ chatId, job }) },
      err => {
        logRpcFailure('Failed to read the chat job:', err)
        if (!cancelled) setLoaded({ chatId, error: rpcFailureDescription(err) ?? 'The job could not be read.' })
      },
    )
    return () => { cancelled = true }
  }, [overseer, chatId])

  const current = loaded?.chatId === chatId ? loaded : null
  if (!current) return null
  if ('error' in current) {
    return <div role="alert" className="px-4 py-2 text-[12px] text-kumo-danger">{current.error}</div>
  }
  const { job } = current
  if (!job) return null

  const revoke = async () => {
    setError(null)
    try {
      const revoked = await overseer.revokeJob(job.jobId)
      setLoaded({ chatId, job: revoked })
    } catch (err) {
      logRpcFailure('Failed to revoke the job:', err)
      setError(rpcFailureDescription(err) ?? 'The job could not be revoked.')
    }
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-kumo-line px-4 py-2 text-[12px] leading-[18px]">
      <div className="min-w-0 text-kumo-default">
        <span className="font-medium">{job.definition.title}</span>
        {' job · '}
        <span className="text-kumo-subtle">{stateText(job)}</span>
        {error && <span role="alert" className="ml-2 text-kumo-danger">{error}</span>}
      </div>
      <div className="flex gap-2">
        <WorkshopButton onClick={() => setHandingOff(true)}>Hand off</WorkshopButton>
        <WorkshopButton tone="danger" disabled={job.state !== 'approved'} onClick={revoke}>
          Revoke
        </WorkshopButton>
      </div>
      {handingOff && (
        <JobDialog
          overseer={overseer}
          handoffFrom={job.jobId}
          modelId={modelId}
          mode={mode}
          onClose={() => setHandingOff(false)}
          onStarted={nextChatId => {
            setHandingOff(false)
            onNavigateToChat(nextChatId)
          }}
        />
      )}
    </div>
  )
}

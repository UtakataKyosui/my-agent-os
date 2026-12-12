import { useState } from 'react'
import type { RpcStub } from 'capnweb'
import type { ChatMode, Overseer } from '@gadgets/workshop-shared/api'
import { WorkshopButton } from '../../components/WorkshopControls'
import { JobDialog } from './JobDialog'

type JobLauncherProps = {
  overseer: RpcStub<Overseer>
  modelId: string | null
  mode: ChatMode
  onStarted: (chatId: number) => void
}

/** Opens the job dialog from the new-chat screen. */
export const JobLauncher = ({ overseer, modelId, mode, onStarted }: JobLauncherProps) => {
  const [open, setOpen] = useState(false)
  return (
    <>
      <WorkshopButton onClick={() => setOpen(true)}>Start a job</WorkshopButton>
      {open && (
        <JobDialog
          overseer={overseer}
          modelId={modelId}
          mode={mode}
          onClose={() => setOpen(false)}
          onStarted={chatId => {
            setOpen(false)
            onStarted(chatId)
          }}
        />
      )}
    </>
  )
}

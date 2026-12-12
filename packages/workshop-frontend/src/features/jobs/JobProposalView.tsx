import type { JobProposal } from '@gadgets/workshop-shared/api'

const SectionTitle = ({ children }: { children: string }) => (
  <h4 className="m-0 mb-1 text-[12px] leading-4 font-medium text-kumo-subtle">{children}</h4>
)

/**
 * What the server fixed for a job and what it will cover once approved: the standard skills, the
 * services with their operations and targets, the connections granted, the work targets and the
 * deliverables. It shows only what the server returned, so an approver reads what they approve.
 */
export const JobProposalView = ({ proposal }: { proposal: JobProposal }) => {
  const { definition } = proposal
  return (
    <div className="space-y-3 text-[12px] leading-[18px] text-kumo-default" data-testid="job-proposal">
      <div>
        <div className="text-[13px] font-medium">{definition.title}</div>
        <div className="text-kumo-subtle">{definition.summary}</div>
        <div className="text-kumo-subtle">Job: {definition.jobKind}</div>
      </div>

      <section>
        <SectionTitle>Skills</SectionTitle>
        <ul className="m-0 list-none space-y-0.5 p-0">
          {proposal.skills.map(skill => (
            <li key={skill.id}>
              <span className="font-mono">{skill.id}</span>
              {' '}
              <span className={skill.resolved ? 'text-kumo-subtle' : 'text-kumo-danger'}>
                {skill.resolved ? 'available' : 'not available in this workspace'}
              </span>
              <div className="text-kumo-subtle">{skill.purpose}</div>
            </li>
          ))}
        </ul>
      </section>

      <section>
        <SectionTitle>Services</SectionTitle>
        <ul className="m-0 list-none space-y-1.5 p-0">
          {definition.servers.map(server => {
            const grant = proposal.grants.find(candidate => candidate.server === server.server)
            return (
              <li key={server.server}>
                <div>
                  <span className="font-medium">{server.server}</span>
                  {' '}
                  <span className="text-kumo-subtle">up to {server.maxAccess}</span>
                </div>
                <div className="text-kumo-subtle">Operations: {server.operations}</div>
                <div className="text-kumo-subtle">Targets: {server.targets}</div>
                {grant ? (
                  <div>
                    Granted: {grant.connectionTitle} ({grant.access})
                    {grant.tools && ` · tools ${grant.tools.join(', ')}`}
                    {grant.resources?.map(rule => ` · ${rule.argument} in ${rule.values.join(', ')}`)}
                  </div>
                ) : (
                  <div className="text-kumo-subtle">Not granted. The job cannot reach it.</div>
                )}
              </li>
            )
          })}
        </ul>
      </section>

      <section>
        <SectionTitle>Work in this workspace</SectionTitle>
        <div>{definition.workTargets}</div>
        <div className="text-kumo-subtle">
          {definition.codeChange ? 'May change code.' : 'Does not change code.'}
        </div>
      </section>

      <section>
        <SectionTitle>Steps</SectionTitle>
        <ol className="m-0 list-decimal space-y-0.5 pl-4">
          {definition.steps.map(step => <li key={step}>{step}</li>)}
        </ol>
      </section>

      <section>
        <SectionTitle>Deliverables</SectionTitle>
        <ul className="m-0 list-disc space-y-0.5 pl-4">
          {definition.deliverables.map(deliverable => <li key={deliverable}>{deliverable}</li>)}
        </ul>
      </section>

      {proposal.handoff && (
        <section>
          <SectionTitle>Continues from</SectionTitle>
          <div>
            {proposal.handoff.role} job, chat {proposal.handoff.chatId}: {proposal.handoff.deliverables.join(', ')}
          </div>
          <div className="text-kumo-subtle">
            Only a reference to these deliverables carries over. No connection, grant or approval does.
          </div>
        </section>
      )}

      {proposal.blockers.length > 0 && (
        <section role="alert" className="text-kumo-danger">
          <SectionTitle>Cannot be approved yet</SectionTitle>
          <ul className="m-0 list-disc space-y-0.5 pl-4">
            {proposal.blockers.map(blocker => <li key={blocker}>{blocker}</li>)}
          </ul>
        </section>
      )}
    </div>
  )
}

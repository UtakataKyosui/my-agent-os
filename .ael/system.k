# Cloudflare OS / 4職種ジョブの最小契約
# リポジトリルート基準。実在ファイルに束縛した境界と、各 Decision に導入条件を記す。
# 静的チェックの範囲と実行時検証は plans/agent-jobs/integration.md を参照。
import ael
import ael.impl
import ael.ref

ael.Component("job_ui") {
    title = "職種選択とチャット操作"
    statement = "要件定義・実装・レビュー・デザイナーの選択、入力、サーバーが返した承認内容と結果の表示を担う。ジョブの要求と利用者の意思を Workshop RPC に渡す。"
    uses = [ael.Use(ref.component("workshop_rpc")) { purpose = "チャットの開始・送信とサーバー側の承認操作を要求する。" }]
    forbids = [
        ael.Forbid(ref.component("workshop_kernel")) { per = [ref.decision("authority_at_kernel")] }
        ael.Forbid(ref.component("mcp_runtime")) { per = [ref.decision("authority_at_kernel")] }
        ael.Forbid(ref.component("mcp_connectors")) { per = [ref.decision("authority_at_kernel")] }
        ael.Forbid(ref.component("native_connectors")) { per = [ref.decision("authority_at_kernel")] }
        ael.Forbid(ref.component("skill_runtime")) { per = [ref.decision("authority_at_kernel")] }
    ]
}

ael.Component("workshop_rpc") {
    title = "Workshop RPC 契約"
    statement = "クライアントとサーバーが共有する RPC の入出力を定義する。ジョブ起動要求には識別子を、承認表示にはサーバーが確定した内容を用いる。"
}

ael.Component("workshop_kernel") {
    title = "Workshop カーネルとエージェント実行"
    statement = "チャット状態、エージェントの開始・再開、binding、観測と操作承認を統括する。職種ジョブでは保存済みの承認を各実行に紐づけ、範囲外を拒否する。"
    uses = [ael.Use(ref.component("workshop_rpc")) { purpose = "公開 RPC 契約を実装する。" }]
}

ael.Component("mcp_connectors") {
    title = "MCP 接続と Portal"
    statement = "接続先、アカウント、接続時のツールスコープを管理する。ジョブでは既存接続の許可範囲を上限として扱う。"
    uses = [ael.Use(ref.component("mcp_runtime")) { purpose = "MCP セッションと保留操作の実行を共有する。" }]
}

ael.Component("mcp_runtime") {
    title = "MCP セッションと操作適用"
    statement = "スコープ付きの実カタログからツールを解決し、観測と保留操作を処理する。ジョブからの呼出しは外部送信前と保留操作適用前に操作と対象の許可を確認する。"
}

ael.Component("native_connectors") {
    title = "GitHub と Notion のネイティブ接続"
    statement = "各サービス固有の RPC セッションを提供する。ジョブへ露出する場合は MCP と同じジョブ許可の制約を個別に適用する。"
}

ael.Component("skill_runtime") {
    title = "Context Library の Skill 読取"
    statement = "コレクションの Skill カタログと本文を提供する。職種ジョブでは許可済みの文書識別子と版に限定する。"
}

ael.Decision("authority_at_kernel") {
    title = "職種選択からジョブ権限を独立させる"
    statement = "実効権限はサーバーのジョブ定義・承認スナップショット・現在の接続権限の共通部分とする。Job ID、起動者、入力と成果物の対象、Skill の識別子と版、接続先・実ツール・操作・対象、有効期限を固定する。未知、範囲外、失効は拒否し、拡張は差分を提示して再承認する。"
    rationale = "チャット UI、文書、カタログ、ロールの表示は入力として扱う。認証済みの RPC、保存済み承認、接続の capability を根拠にすると、再送・再開・別職種への引継ぎでも同じ許可を評価できる。"
    rejected_alternatives = {
        role_as_authority = "画面で選んだ職種や送信したツール一覧を権限として採用する。"
        prompt_only_policy = "プロンプトやツール一覧の表示を絞るだけで実行を制限する。"
    }
    governs = [ref.component("job_ui"), ref.component("workshop_rpc"), ref.component("workshop_kernel"), ref.component("mcp_connectors"), ref.component("mcp_runtime"), ref.component("native_connectors"), ref.component("skill_runtime")]
}

ael.Decision("separate_effect_approval") {
    title = "ジョブ承認と個別の外部操作承認を維持する"
    statement = "ジョブ内でも外部書込みは対象と操作の個別承認を要する。既存の操作承認経路を通し、適用直前にジョブ承認と対象を照合する。引継ぎは成果物と検証根拠を渡し、次ジョブに元の接続能力や承認を継承させない。"
    rationale = "保留操作の適用はモデルのターンや接続セッションより後に起こり得る。保留時点と適用時点で同じ承認・引数を照合すると、別ジョブの承認や期限切れの承認による適用を防げる。"
    governs = [ref.component("workshop_kernel"), ref.component("mcp_runtime"), ref.component("native_connectors")]
}

impl.Bind(ref.component("job_ui")) {
    owns = [impl.glob("packages/workshop-frontend/**"), impl.glob("packages/workshop-frontend-experimental/**")]
}
impl.Bind(ref.component("workshop_rpc")) {
    owns = [impl.glob("packages/workshop-shared/**")]
}
impl.Bind(ref.component("workshop_kernel")) {
    owns = [impl.glob("packages/workshop-backend/**")]
}
impl.Bind(ref.component("mcp_connectors")) {
    owns = [impl.glob("packages/gatekeeper-mcp/**"), impl.glob("packages/gatekeeper-mcp-portal/**")]
}
impl.Bind(ref.component("mcp_runtime")) {
    owns = [impl.glob("packages/mcp-shared/**")]
}
impl.Bind(ref.component("native_connectors")) {
    owns = [impl.glob("packages/gatekeeper-github/**"), impl.glob("packages/gatekeeper-notion/**")]
}
impl.Bind(ref.component("skill_runtime")) {
    owns = [impl.glob("packages/gatekeeper-context/**")]
}

import { BookOpenText, Box, CircleCheck, Flag } from "@multica/ui/icons";
import { LABRASTRO_3D_MODELING_HERO, LABRASTRO_BASELINE_WIKI_HERO, LABRASTRO_ENGINEERING_HERO, LABRASTRO_GOVERNANCE_HERO } from "./labrastro-heroes";
import type { CompleteWhatsNewRelease, WhatsNewRelease } from "./releases";

const GOVERNANCE: CompleteWhatsNewRelease["highlights"][number] = {
  id: "engineering-governance",
  icon: CircleCheck,
  hero: LABRASTRO_GOVERNANCE_HERO,
  action: { kind: "route", to: (p) => p.projects() },
  copy: {
    en: {
      title: "Trace engineering decisions to CI results",
      body: "Assemble contracts from baseline clauses and explore native LikeC4 diagrams in the Wiki. Check PR boundaries, review the verdict across four axes and reuse test evidence from project CI.",
    },
    "zh-Hans": {
      title: "形式化工程治理与 CI 证据追溯",
      body: "从基线条款组装契约，在 Wiki 中查看原生 LikeC4 架构图。审阅 PR 时核验变更边界，查看四轴审阅裁决，并复用项目 CI 的测试证据。",
    },
    "zh-Hant": {
      title: "形式化工程治理與 CI 證據追溯",
      body: "從基線條款組裝契約，在 Wiki 中查看原生 LikeC4 架構圖。審閱 PR 時核對變更邊界，查看四軸審閱裁決，並重用專案 CI 的測試證據。",
    },
    ja: {
      title: "設計判断から CI の証跡までを追跡",
      body: "ベースラインの条項から契約を組み立て、Wiki でネイティブの LikeC4 構成図を確認できます。PR の変更範囲を検証し、4 軸のレビュー判定を確認して、プロジェクト CI のテスト証跡を再利用しましょう。",
    },
    ko: {
      title: "설계 결정부터 CI 근거까지 추적하세요",
      body: "기준선 조항으로 계약을 구성하고 Wiki에서 기본 제공 LikeC4 아키텍처 다이어그램을 확인하세요. PR 변경 범위를 검증하고 네 가지 축의 검토 결과를 확인한 뒤 프로젝트 CI의 테스트 근거를 재사용하세요.",
    },
    fr: {
      title: "Reliez les décisions aux résultats de CI",
      body: "Composez des contrats à partir des clauses de référence et consultez les diagrammes LikeC4 natifs du Wiki. Vérifiez le périmètre des PR, consultez le verdict sur quatre axes et réutilisez les preuves de test de la CI du projet.",
    },
    es: {
      title: "Rastrea decisiones hasta las pruebas de CI",
      body: "Crea contratos a partir de cláusulas de referencia y consulta diagramas nativos de LikeC4 en la Wiki. Verifica el alcance de cada PR, consulta el dictamen en cuatro ejes y reutiliza las evidencias de pruebas de la CI del proyecto.",
    },
    ru: {
      title: "От решений по проекту до результатов CI",
      body: "Соберите контракты из положений базовой документации и изучите встроенные схемы LikeC4 в Wiki. Проверьте границы PR, изучите итоги ревью по четырём осям и используйте результаты тестов из CI проекта повторно.",
    },
    "pt-BR": {
      title: "Rastreie decisões até os testes da CI",
      body: "Monte contratos com cláusulas da linha de base e veja diagramas nativos do LikeC4 na Wiki. Confira os limites de cada PR, veja o parecer em quatro eixos e reutilize as evidências de testes da CI do projeto.",
    },
  },
};

const LABRASTRO_0_16_HIGHLIGHTS: CompleteWhatsNewRelease["highlights"] = [
  {
    id: "project-engineering",
    icon: Flag,
    hero: LABRASTRO_ENGINEERING_HERO,
    action: { kind: "route", to: (p) => p.projects() },
    copy: {
      en: {
        title: "Steer whole projects beyond individual tasks",
        body: "While tasks track single items, Engineering steers the whole project. Enable it from the project menu to set strategy and Delivery milestones (M1, M2…) with agents, inspect dependencies in Star Map, answer interactive Decision Cards right on Overview, and review each milestone before unlocking the next.",
      },
      "zh-Hans": {
        title: "从盯单条任务，到按工程掌舵全局",
        body: "任务追踪单点执行，工程管理统筹项目全局。在项目菜单启用「工程管理」，即可与智能体拟定推进方针、划分交付里程碑（M1、M2…）并在「星图」总览依赖；待拍板取舍会凝练为交互式「决策卡」汇总到项目概览一屏定夺，每个里程碑复盘确认后再解锁下一阶段。",
      },
      "zh-Hant": {
        title: "從單一任務到工程總覽，統籌專案全局",
        body: "任務追蹤單點執行，工程總覽統籌專案全局。在專案選單點選「啟用總覽」，即可與 AI 代理擬定推進方針、劃分交付里程碑（M1、M2…），並在「星圖」總覽相依關係；待拍板的取捨會凝練為互動式「決策卡」，匯總到專案概覽一屏定奪，每個里程碑復盤確認後再解鎖下一階段。",
      },
      ja: {
        title: "個別タスクの管理から、プロジェクト全体の工程概要へ",
        body: "タスクは個別の実行を追い、工程概要はプロジェクト全体を統括します。プロジェクトメニューから「概要を有効化」を選ぶと、エージェントと推進方針を定め、交付マイルストーン（M1、M2…）を設定し、「スターマップ」で依存関係を俯瞰できます。判断が必要な事項はインタラクティブな「決定カード」としてプロジェクト概要に集約され、各マイルストーンの振り返りを確認してから次の段階を解放できます。",
      },
      ko: {
        title: "개별 태스크를 넘어 프로젝트 전체를 관리하세요",
        body: "태스크는 개별 실행을 추적하고, 엔지니어링 개요는 프로젝트 전체를 총괄합니다. 프로젝트 메뉴에서 '개요 사용'을 선택하면 에이전트와 추진 방침을 세우고, 제공 마일스톤(M1, M2…)을 나누며, '스타 맵'에서 의존 관계를 살필 수 있습니다. 결정이 필요한 선택지는 인터랙티브 '결정 카드'로 프로젝트 개요에 모이며, 각 마일스톤을 회고하고 확인한 뒤 다음 단계를 열 수 있습니다.",
      },
      fr: {
        title: "Pilotez tout le projet, au-delà des tâches individuelles",
        body: "Les tâches suivent l'exécution ponctuelle ; la vue d’ensemble de l'ingénierie orchestre tout le projet. Sélectionnez « Activer la vue » dans le menu du projet pour définir avec les agents la stratégie de livraison, planifier les jalons de livraison (M1, M2…) et visualiser les dépendances dans la « Carte stellaire ». Les arbitrages en attente deviennent des « cartes de décision » interactives dans l'Aperçu du projet ; après le bilan de chaque jalon, vous débloquez l'étape suivante.",
      },
      es: {
        title: "Dirige todo el proyecto, más allá de las tareas individuales",
        body: "Las tareas siguen la ejecución puntual; el Resumen de ingeniería coordina el proyecto completo. Selecciona «Activar resumen» en el menú del proyecto para definir con los agentes la estrategia de entrega, dividir los hitos de entrega (M1, M2…) y ver las dependencias en el «Mapa estelar». Las decisiones pendientes se convierten en «tarjetas de decisión» interactivas en el Resumen del proyecto; revisa cada hito antes de desbloquear la siguiente fase.",
      },
      ru: {
        title: "Управляйте всем проектом, а не только отдельными задачами",
        body: "Задачи отслеживают отдельные работы, а Обзор разработки координирует весь проект. Выберите «Включить обзор» в меню проекта, чтобы вместе с агентами определить стратегию поставки, разбить вехи поставки (M1, M2…) и увидеть зависимости на «Карте задач». Вопросы, требующие решения, собираются в интерактивные «карточки решений» в Обзоре проекта, а следующий этап открывается после проверки итогов каждой вехи.",
      },
      "pt-BR": {
        title: "Conduza o projeto inteiro, além das tarefas individuais",
        body: "As tarefas acompanham a execução pontual; o Engineering coordena o projeto inteiro. Selecione \"Enable Engineering\" no menu do projeto para definir com os agentes a estratégia de entrega, dividir os marcos de entrega (M1, M2…) e visualizar as dependências no \"Star Map\". As escolhas pendentes viram \"cartões de decisão\" interativos na Visão geral do projeto; revise cada marco antes de liberar a próxima fase.",
      },
    },
  },
  {
    id: "baseline-wiki",
    icon: BookOpenText,
    hero: LABRASTRO_BASELINE_WIKI_HERO,
    action: { kind: "route", to: (p) => p.projects() },
    copy: {
      en: {
        title: "Build the baseline Wiki with your agents",
        body: "Write specs and architecture docs with agents in a project's Baseline Wiki: nested pages, backlinks, a knowledge graph, and links to related tasks. Select text and @ an agent to discuss a revision; import or export the whole library and attachments as a ZIP.",
      },
      "zh-Hans": {
        title: "与智能体共建项目基线 Wiki",
        body: "在项目的「基线 Wiki」里与智能体共建规格和架构文档，支持多级页面树、双向引用、知识关系图谱和任务关联溯源。划选段落 @ 智能体即可讨论修订，整库文档和附件可用 ZIP 一键导入导出。",
      },
      "zh-Hant": {
        title: "與 AI 代理共建專案基線 Wiki",
        body: "在專案的「基線 Wiki」裡與 AI 代理共建規格與架構文件，支援多層級頁面樹、雙向連結、知識圖譜與任務關聯溯源。劃選段落 @ AI 代理即可討論修訂，整庫文件與附件可用 ZIP 一鍵匯入與匯出。",
      },
      ja: {
        title: "エージェントとプロジェクトのベースライン Wiki を共創",
        body: "プロジェクトの「ベースライン Wiki」で、エージェントと仕様書やアーキテクチャ文書を作成できます。階層構造のページツリー、双方向リンク、ナレッジグラフ、タスクとの関連付けによるトレーサビリティに対応。段落を選択して @ エージェントをメンションすれば修正を相談でき、文書と添付ファイル一式を ZIP でインポート・エクスポートできます。",
      },
      ko: {
        title: "에이전트와 함께 구축하는 프로젝트 베이스라인 Wiki",
        body: "프로젝트의 '베이스라인 Wiki'에서 에이전트와 함께 사양 및 아키텍처 문서를 작성하세요. 다단계 페이지 트리, 양방향 링크, 지식 그래프와 작업 연결을 통한 추적성을 지원합니다. 문단을 선택해 @ 에이전트를 멘션하면 수정을 논의할 수 있고, 전체 문서와 첨부 파일을 ZIP으로 한 번에 가져오고 내보낼 수 있습니다.",
      },
      fr: {
        title: "Co-construisez le Wiki de référence du projet avec les agents",
        body: "Rédigez vos spécifications et documents d'architecture avec les agents dans le « Wiki de référence » du projet : arborescence de pages à plusieurs niveaux, liens bidirectionnels, graphe de connaissances et traçabilité par association de tâches. Sélectionnez un passage et @mentionnez un agent pour discuter d'une révision ; importez ou exportez tous les documents et pièces jointes en un clic via ZIP.",
      },
      es: {
        title: "Construye con los agentes la Wiki de referencia del proyecto",
        body: "Redacta especificaciones y documentos de arquitectura con los agentes en la «Wiki de referencia» del proyecto: árbol de páginas multinivel, enlaces bidireccionales, grafo de conocimiento y trazabilidad mediante tareas vinculadas. Selecciona un párrafo y menciona con @ a un agente para debatir una revisión; importa o exporta toda la documentación y los adjuntos en un clic con ZIP.",
      },
      ru: {
        title: "Создавайте базовую вики проекта вместе с агентами",
        body: "В «Базовой вики» проекта ведите спецификации и архитектурную документацию совместно с агентами: многоуровневое дерево страниц, двусторонние ссылки, граф знаний и связи с задачами для отслеживания. Выделите фрагмент и упомяните @ агента, чтобы обсудить правки; всю базу документов с вложениями можно импортировать и экспортировать в один клик через ZIP.",
      },
      "pt-BR": {
        title: "Construa a Baseline Wiki do projeto com os agentes",
        body: "Crie especificações e documentos de arquitetura com os agentes na \"Baseline Wiki\" do projeto: árvore de páginas em vários níveis, links bidirecionais, grafo de conhecimento e rastreabilidade por tarefas vinculadas. Selecione um trecho e @mencione um agente para discutir uma revisão; importe ou exporte toda a base de documentos e anexos com um clique em ZIP.",
      },
    },
  },
  {
    id: "agent-3d-modeling",
    icon: Box,
    hero: LABRASTRO_3D_MODELING_HERO,
    copy: {
      en: {
        title: "Agents can now deliver 3D models",
        body: "Agents can model, set up materials and lighting, and export a .glb. Rotate and zoom it right in tasks and chats, then click the surface and Copy coordinates to point at exactly what to change. To let an agent work in your local modeling environment, you can request access.",
      },
      "zh-Hans": {
        title: "智能体现在能交付 3D 模型",
        body: "智能体可以完成三维建模、材质灯光并导出 .glb 模型。在任务和对话里直接旋转缩放检视，单击模型表面拾取并「复制坐标」，就能精确指出要改的位置；想让智能体直接操作你的本地建模环境，可按需申请开通接入。",
      },
      "zh-Hant": {
        title: "AI 代理現在能交付 3D 模型",
        body: "AI 代理可以完成 3D 建模、材質燈光設定並匯出 .glb 模型。在任務與對話中直接旋轉縮放檢視，單擊模型表面拾取並「複製座標」，就能精確指出要修改的位置；想讓 AI 代理直接操作你的本地建模環境，可按需申請開通接入。",
      },
      ja: {
        title: "エージェントが 3D モデルを納品できるように",
        body: "エージェントが 3D モデリングやマテリアル・ライティング設定を行い、.glb モデルとして書き出せます。タスクやチャット上で回転・ズームして確認し、モデルの表面をクリックして「座標をコピー」すれば修正したい箇所を正確に伝えられます。エージェントにローカルのモデリング環境を直接操作させたい場合は、必要に応じてアクセスを申請できます。",
      },
      ko: {
        title: "이제 에이전트가 3D 모델까지 납품합니다",
        body: "에이전트가 3D 모델링과 재질·조명 작업을 마친 뒤 .glb 모델로 내보낼 수 있습니다. 태스크와 채팅에서 모델을 바로 회전·확대해 \uC0B4\uD3B4\uBCF4\uACE0, 표면을 클릭해 '좌표 복사'를 눌러 수정할 위치를 정확히 짚어 줄 수 있습니다. 에이전트가 로컬 모델링 환경을 직접 제어하도록 하려면 필요에 따라 접근 권한을 신청할 수 있습니다.",
      },
      fr: {
        title: "Les agents peuvent désormais livrer des modèles 3D",
        body: "Les agents peuvent réaliser la modélisation 3D, les matériaux et l'éclairage, puis exporter des modèles .glb. Faites-les pivoter et zoomez directement dans les tâches et les conversations, puis cliquez sur la surface et « Copier les coordonnées » pour indiquer précisément quoi modifier. Pour laisser un agent travailler dans votre environnement de modélisation local, vous pouvez demander l'accès.",
      },
      es: {
        title: "Los agentes ahora pueden entregar modelos 3D",
        body: "Los agentes pueden encargarse del modelado 3D, los materiales y la iluminación, y exportar modelos .glb. Gira y haz zoom directamente en tareas y chats; haz clic en la superficie y «Copiar coordenadas» para indicar con precisión qué ajustar. Si quieres que un agente trabaje en tu entorno de modelado local, puedes solicitar acceso.",
      },
      ru: {
        title: "Агенты теперь могут создавать и сдавать 3D-модели",
        body: "Агенты выполняют 3D-моделирование, настраивают материалы и освещение и экспортируют модели .glb. Вращайте и масштабируйте модель прямо в задачах и чатах, а кликом по поверхности и кнопкой «Копировать координаты» точно указывайте место правки. Если нужно, чтобы агент работал в вашей локальной среде моделирования, можно запросить доступ.",
      },
      "pt-BR": {
        title: "Agentes agora podem entregar modelos 3D",
        body: "Os agentes podem fazer modelagem 3D, materiais e iluminação, além de exportar modelos .glb. Gire e dê zoom diretamente nas tarefas e conversas; clique na superfície e em \"Copy coordinates\" para indicar com precisão o que ajustar. Para permitir que um agente trabalhe no seu ambiente de modelagem local, você pode solicitar acesso.",
      },
    },
  },
];

export function withLabrastroWhatsNewReleases(releases: CompleteWhatsNewRelease[]): CompleteWhatsNewRelease[] {
  return releases.map((release) => {
    if (release.version === "0.19.0") {
      return { ...release, highlights: [GOVERNANCE, ...release.highlights] };
    }
    if (release.version !== "0.16.0") return release;
    return {
      ...release,
      highlights: [
        ...LABRASTRO_0_16_HIGHLIGHTS,
        ...release.highlights.filter((highlight) => highlight.id !== "workspace-plans"),
      ],
    };
  });
}

export function workspaceReleases(releases: readonly WhatsNewRelease[], workbenchEnabled: boolean) {
  return releases.flatMap((release) => {
    const highlights = workbenchEnabled
      ? release.highlights
      : release.highlights.filter((card) => !card.requiresProjectWorkbench);
    if (!highlights.length) return [];
    return highlights.length === release.highlights.length ? release : { ...release, highlights };
  });
}

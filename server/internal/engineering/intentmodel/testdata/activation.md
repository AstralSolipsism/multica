## [BR-4] Activation

Only A is in scope. Does approval activate an already completed A?

```intent-events
{
  "schema":"intent.v1","policies":["replay","onApproval"],"policy":"replay",
  "required_lanes":["design","implementation"],
  "scenario":{
    "fixture":{"basis":"old","target":"new","changes":["A","B"],
      "initial":{"approved":false,"done":[],"effective":0}},
    "event_defs":{
      "P":{"kind":"approve","applies_to_scope":{"kind":"bound_issues","issue_ids":["A"]},"activation_rule":"on_bound_issues_done"},
      "A":{"kind":"done","issue":"A"},"B":{"kind":"done","issue":"B"}
    },
    "traces":[
      {"trace_id":"PAB","events":["P","A","B"]},
      {"trace_id":"PBA","events":["P","B","A"]},
      {"trace_id":"BPA","events":["B","P","A"]},
      {"trace_id":"APB","events":["A","P","B"]},
      {"trace_id":"ABP","events":["A","B","P"]},
      {"trace_id":"BAP","events":["B","A","P"]}
    ],
    "controls":{
      "positive":{"policy":"replay","trace_id":"PBA","values":[0,0,1]},
      "negative":{"policy":"replay","trace_id":"APB","values":[0,0,1]}
    },
    "quint":{"max_steps":3,"max_samples":200,"seed":1888}
  }
}
```

```vdmsl
module Activation
exports all
definitions

types
  Event = <ApproveA> | <DoneA> | <DoneB>;
  Version = <Old> | <New>;

functions
  -- Only A is in the approved scope. Each event occurs once.
  -- The relation constrains the observable version, not the storage algorithm.
  accepts: Version * bool * Event * Version -> bool
  accepts(before, approved, event, after) ==
    if before = <New> then after = <New>
    elseif approved and event = <DoneA> then after = <New>
    else after = <Old>;

  -- observed contains the version read immediately after each event.
  replay: seq of Event * seq of Version -> bool
  replay(events, observed) ==
    forall i in set inds events &
      accepts(if i = 1 then <Old> else observed(i-1),
              <ApproveA> in set elems events(1,...,i-1),
              events(i), observed(i))
  pre len events = len observed and len events = 3 and card elems events = 3;

  -- A proposal only. With just A eligible, approval can also activate
  -- an already completed A. B must never be the cause of activation.
  onApproval: seq of Event -> seq of Version
  onApproval(events) ==
    [if <ApproveA> in set elems events(1,...,i) and
        <DoneA> in set elems events(1,...,i)
     then <New> else <Old> | i in set inds events]
  pre len events = 3 and card elems events = 3;

  -- Leave the choice open while discussing the two policies.
  candidate: seq of Event * seq of Version -> bool
  candidate(events, observed) ==
    replay(events, observed) or observed = onApproval(events)
  pre len events = len observed and len events = 3 and card elems events = 3
end Activation
```

```quint
module activation {
  var approved: bool
  var doneA: bool
  var doneB: bool
  var active: bool
  var lastEvent: str
  var wrongTrigger: bool

  action init = all {
    approved' = false, doneA' = false, doneB' = false, active' = false,
    lastEvent' = "start", wrongTrigger' = false,
  }
  action move(loose: bool): bool = {
    nondet e = Set("approveA", "completeA", "completeB").filter(x =>
      if (x == "completeA") not(doneA) else if (x == "completeB") not(doneB) else not(approved)
    ).oneOf()
    val a = e == "completeA"
    val b = e == "completeB"
    val nextActive = active or (approved and (a or (loose and b and doneA)))
    all {
      approved' = (approved or (not(a) and not(b))),
      doneA' = (doneA or a), doneB' = (doneB or b),
      active' = nextActive, lastEvent' = e,
      wrongTrigger' = (not(active) and nextActive and not(a)),
    }
  }
  action step = move(false)
  action looseStep = move(true)
  val eligibleTrigger = not(wrongTrigger)
}
```

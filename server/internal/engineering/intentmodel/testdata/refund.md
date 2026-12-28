A partial refund may bring the cumulative amount up to the amount paid.
The initial state records the amount paid and the amount already refunded.
An observation of 1 denotes approval, 0 denotes rejection.

```intent-events
{
  "schema":"intent.v2", "policies":["cap"], "policy":"cap", "required_lanes":["design"],
  "scenario":{
    "fixture":{"initial":[100,40],"domain":[0,1],
      "entries":{"cap":{"derive":"decisions","accept":"legal"}}},
    "event_defs":{
      "exact":{"kind":"Refund","args":[60]},
      "over":{"kind":"Refund","args":[61]},
      "lower":{"kind":"Refund","args":[50]},
      "extra":{"kind":"Refund","args":[1]}
    },
    "traces":[
      {"trace_id":"at-limit","events":["exact"]},
      {"trace_id":"over-limit","events":["over"]},
      {"trace_id":"split","events":["lower","extra"]}
    ],
    "controls":{
      "positive":{"policy":"cap","trace_id":"at-limit","values":[1]},
      "negative":{"policy":"cap","trace_id":"over-limit","values":[1]}
    }
  }
}
```

```vdmsl
module Refund
exports all
definitions
types
  State = seq of int;
  Event = <Refund> * seq of int;
functions
  decisions: State * seq of Event -> seq of seq of int
  decisions(s, es) ==
    if es = [] then []
    else let amount = (hd es).#2(1),
             total = s(2) + amount in
      if total <= s(1)
      then [[1]] ^ decisions([s(1),total], tl es)
      else [[0]] ^ decisions(s, tl es);

  legal: State * seq of Event * seq of int -> bool
  legal(s,es,vs) == decisions(s,es) = [[v] | v in seq vs]
end Refund
```

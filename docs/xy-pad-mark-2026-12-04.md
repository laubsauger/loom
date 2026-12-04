# A read-only mark on the XY Pad (§T2030b)

2026-12-04. Owner, in the studio: *"a grid controller, like XY controller, where we can move
the spot and where the spot is reflected where we currently are in the space"*. The pad sets
where the body stands; the mark shows where the tracked person stands, on the same plan.

## How a TouchDesigner panel does it

Read on Derivative's pages on 2026-12-04; what is not quoted is marked INFERRED.

| Piece | TouchDesigner |
|---|---|
| The pad | A [Slider COMP](https://docs.derivative.ca/Slider_COMP) with Slider Type `slideruv`: "A slider that tracks movement in both **u** and **v** Panel Values". Its place is `value0`, and `value1`: "The slider's V position for two dimensional sliders (UV)". |
| The knob | A panel inside the slider whose position follows those panel values (INFERRED: the page does not say how the knob is drawn; the palette's sliders do it with a child Container). |
| A second marker from a CHOP | Another child [Container COMP](https://docs.derivative.ca/Container_COMP) in the slider. Its `x` and `y` ("Specify the horizontal position, in panel units, relative to its parent.") are expressions on a CHOP channel, scaled from the channel's range to the slider's width and height by the author (INFERRED: an expression or a Math CHOP's range). |
| The marker never takes the drag | `clickthrough` on the marker: "When enabled all mouse clicks are ignored by this Panel Component." The slider under it still gets the mouse. |
| Which is on top | `layer`: "Specifies the order the panel components are drawn in, similar to layers in Photoshop." |
| Or painted, not a panel | The marker drawn into the slider's Background TOP (`top`: "Allows you to specify a TOP as the background for the panel."), a circle whose centre the CHOP drives (INFERRED). |

Three things hold in every form. **The marker is not a panel value of the slider**: nothing
the slider outputs changes when the marker moves, and nothing the hand does moves the marker.
**Its numbers are ordinary parameters with an expression on a channel.** **The author maps
units**: the marker is placed in panel units, so a channel in metres is scaled by hand, and
clamping at the edge is another operator (INFERRED: a Limit CHOP or `tdu.clamp`).

## What Loom builds

- Three parameters on the XY Pad: **Mark** (a switch, off by default), **Mark X**, **Mark Y**.
  Mark X and Mark Y are ordinary numbers that take an expression, such as
  `op('body_live').chan.roomX`. A switch says "no mark" because a number has no empty value
  and Reset writes a parameter's default back, so "nothing stored" cannot be reached again
  from the inspector once a value has been typed.
- The mark is drawn **in the pad's own Min..Max**, the range the puck is drawn in, so no
  unit mapping is authored: a pad of ±2 m and a channel in metres share one plan. Outside
  the range it is held at the edge.
- It is **authoring, not state**: the pad publishes only `<channel>X` and `<channel>Y`, a
  drag writes only X and Y, and no preset holds Mark, Mark X or Mark Y.
- It reads as neither of the pad's other two marks: the puck is a filled disc in the signal
  colour, the default a dim hairline ring, the mark a ring with a dot in the text colour.
  It is drawn under the puck.
- A driven mark is sampled as a driven widget's value is (ten times a second, on the
  Controls tab). A surface with no reader (a pad's body on the canvas) draws a mark at
  stored numbers and no driven one: the number retained under an expression is not where
  the thing is.

Body Mesh In's side: `roomX`, `roomY`, `roomZ` (the hips' midpoint of the pose shown, in HMR
Studio's floor frame) and `x`, `y`, `z` (the same point where the body is drawn).

## Not built

- **The phone's pad tile.** A phone draws from the document's stored values
  (`devices/phone/phone-snapshot.ts`) and has no path for a number a channel drives, so a
  mark an expression drives cannot be shown there without a live-value message the phone
  protocol does not have. Open in §T2030b.

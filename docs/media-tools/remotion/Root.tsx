import { Composition } from "remotion";
import { Tour, tourLength, Teaser, teaserLength } from "./Tour";

export const Root = () => (
  <>
    <Composition id="Tour" component={Tour} durationInFrames={tourLength} fps={30} width={1280} height={720} />
    <Composition id="Teaser" component={Teaser} durationInFrames={teaserLength} fps={30} width={1280} height={720} />
  </>
);

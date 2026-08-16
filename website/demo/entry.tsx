import React from "react";
import { Composition, registerRoot } from "remotion";
import { HeroDemo } from "./HeroDemo";

const Root: React.FC = () => (
  <Composition
    id="HeroDemo"
    component={HeroDemo}
    durationInFrames={720}
    fps={30}
    width={1600}
    height={900}
  />
);

registerRoot(Root);

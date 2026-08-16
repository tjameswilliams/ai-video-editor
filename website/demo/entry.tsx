import React from "react";
import { Composition, registerRoot } from "remotion";
import { HeroDemo } from "./HeroDemo";
import { FEATURE_LOOPS } from "./FeatureLoops";

const Root: React.FC = () => (
  <>
    <Composition
      id="HeroDemo"
      component={HeroDemo}
      durationInFrames={720}
      fps={30}
      width={1600}
      height={900}
    />
    {Object.entries(FEATURE_LOOPS).map(([id, component]) => (
      <Composition
        key={id}
        id={`feature-${id}`}
        component={component}
        durationInFrames={240}
        fps={30}
        width={640}
        height={400}
      />
    ))}
  </>
);

registerRoot(Root);

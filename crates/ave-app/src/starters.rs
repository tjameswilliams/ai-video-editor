//! First projects for people who are new, in which the AI shows them around.

use gpui_kit::assets::IconName;

pub struct Starter {
    pub icon: IconName,
    pub title: &'static str,
    pub about: &'static str,
    /// What to call the project.
    pub project: &'static str,
    pub size: (u32, u32),
    /// What people say to the AI first. It stays in the chat, so it is written
    /// the way people talk.
    pub request: &'static str,
}

pub const STARTERS: &[Starter] = &[
    Starter {
        icon: IconName::Captions,
        title: "Record a short with captions",
        about: "Film yourself, and add captions that follow your words",
        project: "My first short",
        size: (1080, 1920),
        request: "I am new here. I want to record a short vertical video of myself and add captions that follow my words. Take me through it one step at a time, keep each step short, and wait for me in between. First check whether transcribing is set up, and tell me exactly what to do if it is not. Then tell me how to record. Once the recording is on the timeline, transcribe it, add the captions and look at how they came out.",
    },
    Starter {
        icon: IconName::Clapperboard,
        title: "Generate a scene with ComfyUI",
        about: "Make several shots with AI and put them together",
        project: "My first scene",
        size: (1920, 1080),
        request: "I am new here. I want to generate videos with ComfyUI and make a short scene of several shots from them. Start by checking whether ComfyUI answers and whether there are workflows. If not, take me through setting that up. Then help me plan a first scene of three shots, and make them one by one after I agree. Keep each step short, and wait for me in between.",
    },
    Starter {
        icon: IconName::Palette,
        title: "Make a style guide for my brand",
        about: "Colors, fonts and tone that every video follows",
        project: "Brand",
        size: (1920, 1080),
        request: "I am new here. I want a style guide for my brand, so that all my videos look and sound alike. Ask me about the brand, one question at a time. I may give you a logo or pictures here. Then write the style guide, have this project follow it, and make one title with it so that I can see what it does.",
    },
    Starter {
        icon: IconName::ChartColumn,
        title: "Explain something with graphics",
        about: "Animated numbers, charts and text that tell a story",
        project: "My first explainer",
        size: (1920, 1080),
        request: "I am new here. I want to make a video of animated graphics that explains something. Ask me what it is about and which numbers or facts it should show. Then show me a short plan, and make it after I agree. Tell me in a few words what you are doing as you go.",
    },
];

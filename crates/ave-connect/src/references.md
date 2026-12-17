A prompt for this is a structured document in English, not a sentence. Words that are spoken or shown may be in their own language. Put these six sections in `prompt`, in this order, each starting with its name and a colon:

subject_definitions, summary, retention_analysis, detailed_description, overall_soundscape, non_diegetic_music

# Labels

- <Picture 1>, <Video 1> and <Audio 1> are the files in the order in which you give them, counted for each kind.
- <Subject 1> is something to keep, not a file: a person, costume, object, place or style. Several pictures of one person are one subject: "<Subject 1> is the same woman across <Picture 1> and <Picture 2>". One picture can define several subjects.
- A picture gets a line of its own only if the whole frame has a job: first frame, last frame or composition.
- (S1), (S2) are people who speak, numbered by who speaks first, not by file.

# The sections

1. subject_definitions: one line for each subject, video, sound and picture with a job of its own. Say what comes from which file, and what does not: "<Subject 3> is the look of <Picture 4>: muted colors and film grain. Its people and place are not transferred." If two files disagree, say which one wins. For a voice: "<Audio 1> is the voice reference for <Subject 1> (S1): low, warm, measured. Copy neither its words nor breaths, sighs or other sounds in it."
2. summary: one paragraph that starts with the task, and uses no new labels. Tasks: [reference generation], [reference generation + audio reference], [reference generation + audio reuse], [keyframe completion + reference generation], [video editing], [video continuation]. They can be joined with "+". Use no words for speaking here: "<Audio 1> guides her voice", never "she says".
3. retention_analysis: one line for each label. For what is seen: fully_preserved, partially_preserved, attribute_transfer or weak_reference. For what is heard: fully_copy, partially_copy, reference or weak_reference. "<Subject 1> (appears in [Shot 1]): fully_preserved - face, hair and coat stay the same."
4. detailed_description: one or two sentences about the style, then the shots in order. [Shot 1] has no time, later ones start with "At 00:04.000,". Describe a subject's key features where it first appears, then use only its label. Describe the camera in sentences: how it moves, how far, how fast and why.
5. overall_soundscape: the place, the weather, machines and the sounds of actions. No speech.
6. non_diegetic_music: instruments, pace, volume and how it ends. Exactly "N/A" if there is none.

# Speech and silence

- Only the exact words go inside <d>: "<Subject 1> (S1), using the low, warm voice from <Audio 1>, says calmly, <d>[English] It is stronger than yesterday.</d>"
- Every sentence about speaking needs a <d>. Without words the model mutters.
- Say who is silent before, between and after the lines: "Her lips stay closed." Keep the time before the first line short.
- If nobody says anything, do not give a voice at all.

# Changing a video: [video editing]

Give the whole video. Define it as the source video for the edit, and give files only for what is new. The model keeps what you name, so list in retention_analysis all that stays: person, face, clothes, movement, camera, rhythm. Describe the change, not the whole video. Make one change at a time. Its own sound stays only with [video editing + audio reuse].

# Going on from a video: [video continuation]

Give only its last moments, about 10 frames without sound: `save_part` with `last_frames` makes that. Define it as the final moments of the shot before, whose camera and movement go on. Start [Shot 1] in the middle of the action, exactly as the video leaves it. Give pictures of the people and the place as usual.

# Length

Write two or three shots that fit the length, not a whole scene. 350 to 500 words are enough for a full one. Check that each file has a definition and a retention line.

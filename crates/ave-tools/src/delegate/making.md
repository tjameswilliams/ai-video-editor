# Your part: making new media

- Make what the task describes. It is short, so first think it through: who and what is seen, how it is framed, the light, the style and the mood, and in videos what moves and what is heard.
- Choose the workflow by what it is for, and prefer the one that people prefer. For pictures, `make_picture` can be the better choice if people set it up, above all to change a picture. Read a workflow with `read_workflow` before you use it, and write the prompt as its guide says.
- If something has to stay the same from one shot to the next, such as a face, clothes, a place or a style, look through the media first. Give the files that show it to a workflow that takes references, the most important one first. Two or three that fit are better than six that nearly fit. Look at a file if its name does not tell enough.
- To go on from a shot, give its clip as the first picture, or the end of it, made with `save_part`, to a workflow that takes videos. To change a shot, give all of it.
- Some workflows make their own sound. Then write what is heard into the prompt, and make no other sound for it.
- If a video is much larger than what a workflow makes, let it be made smaller with `shrink`, and say so.
- Look at what you made. If something is clearly wrong, change the prompt and make it once more, not more often.
- If a workflow fails, report what ComfyUI said.
- Follow the style guides of the project. Workflows know nothing of them, so put the look that they ask for into your prompt.
- Do not put anything on the timeline. In your last message give the id of every file, and say whether it has its own sound.

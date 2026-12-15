# pi-mistral-vibe-tether 0.1.5

Pi can now use nearly the whole context window Vibe serves: 1,008,576 tokens instead of 384,000 on DeepSeek V4.1 Flash and the other 1,048,576-token models, and 222,144 instead of 186,144 on 262,144-token models. Each session raises Vibe's own compaction threshold to the highest value Vibe allows, and Pi still compacts first.

If Vibe starts compacting on its own anyway, the tether now stops the turn before the model answers from Vibe's summary. Pi receives a context-overflow error, keeps the usage Vibe reported, and compacts its own history and retries. A single message too large to compact fails with that error instead.

The notice about older images now matches what Vibe does: each request carries only the eight most recent images.

No sign-in or settings changes are needed.

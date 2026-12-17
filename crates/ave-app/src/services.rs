//! AI services that people are likely to use.

/// A service, with what people should know to start with it.
pub struct Known {
    pub name: &'static str,
    pub about: &'static str,
    pub address: &'static str,
    /// A good model to start with. Empty if that depends on what is there.
    pub model: &'static str,
    pub how: &'static str,
    /// Where people get a key, or the program.
    pub page: &'static str,
    pub needs_key: bool,
}

pub const SERVICES: &[Known] = &[
    Known {
        name: "Anthropic",
        about: "Claude, from those who make it",
        address: "https://api.anthropic.com",
        model: "claude-opus-5-5",
        how: "Create an account, add some credit and make an API key. It starts with sk-ant-. A subscription to the Claude apps does not include this.",
        page: "https://platform.claude.com/settings/keys",
        needs_key: true,
    },
    Known {
        name: "OpenAI",
        about: "GPT models, and transcripts with the same key",
        address: "https://api.openai.com/v1",
        model: "gpt-6.2-sol",
        how: "Create an account, add some credit and make an API key. Transcripts, captions and search by meaning then work with it too. A ChatGPT subscription does not include this.",
        page: "https://platform.openai.com/api-keys",
        needs_key: true,
    },
    Known {
        name: "OpenRouter",
        about: "One key for the models of almost everyone",
        address: "https://openrouter.ai/api/v1",
        model: "anthropic/claude-opus-5.5",
        how: "Create an account, add some credit and make an API key. It starts with sk-or-. You can change to another model whenever you like.",
        page: "https://openrouter.ai/keys",
        needs_key: true,
    },
    Known {
        name: "DeepSeek",
        about: "Capable, and costs little",
        address: "https://api.deepseek.com",
        model: "deepseek-flash",
        how: "Create an account, add some credit and make an API key. Choose a model that can look at pictures, or the AI cannot see your video.",
        page: "https://platform.deepseek.com/api_keys",
        needs_key: true,
    },
    Known {
        name: "Z.ai",
        about: "GLM models",
        address: "https://api.z.ai/api/paas/v4",
        model: "glm-5.4",
        how: "Create an account, add some credit and make an API key.",
        page: "https://z.ai/manage-apikey/apikey-list",
        needs_key: true,
    },
    Known {
        name: "LM Studio",
        about: "Models on this computer, with an app to find them",
        address: "http://localhost:1234/v1",
        model: "",
        how: "Download a model that can use tools, and give it room for at least 32,000 tokens. Then open the Developer tab and start the server.",
        page: "https://lmstudio.ai",
        needs_key: false,
    },
    Known {
        name: "Ollama",
        about: "Models on this computer, from the command line",
        address: "http://localhost:11434/v1",
        model: "",
        how: "Pull a model that can use tools, and set the context length to at least 32,000 tokens in the settings of Ollama.",
        page: "https://ollama.com",
        needs_key: false,
    },
    Known {
        name: "llama.cpp",
        about: "A small server for GGUF files",
        address: "http://localhost:8080/v1",
        model: "",
        how: "Start it with: llama-server --jinja -c 32768 -m your-model.gguf",
        page: "https://github.com/ggml-org/llama.cpp",
        needs_key: false,
    },
    Known {
        name: "vLLM",
        about: "A fast server for large graphics cards",
        address: "http://localhost:8000/v1",
        model: "",
        how: "Start it with tools switched on: vllm serve your-model --enable-auto-tool-choice --tool-call-parser followed by the parser for your model.",
        page: "https://docs.vllm.ai",
        needs_key: false,
    },
    Known {
        name: "Another service",
        about: "Anything that works like OpenAI or Anthropic",
        address: "",
        model: "",
        how: "Enter the address of its API, which often ends with /v1, and a key if it needs one.",
        page: "",
        needs_key: false,
    },
];

impl Known {
    /// Whether it is a program on this computer.
    pub fn is_local(&self) -> bool {
        self.address.starts_with("http://localhost")
    }
}

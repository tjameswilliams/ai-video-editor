//! The steps of larger work, which people can see and agree with.

use ave_ai::{Cancel, Output};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::input::{list, object, one_of, parse, switch, text};
use crate::{Def, Group, Toolbox};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub title: String,
    pub steps: Vec<Step>,
    /// Whether people agreed, so that it can be carried out.
    pub is_agreed: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Step {
    #[serde(alias = "step")]
    pub text: String,
    #[serde(default)]
    pub state: State,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    #[default]
    Waiting,
    Working,
    Done,
    Failed,
}

impl Plan {
    pub fn is_done(&self) -> bool {
        self.steps.iter().all(|s| s.state == State::Done)
    }

    /// The plan for a model that starts to work, as it may have forgotten it.
    pub fn in_words(&self) -> String {
        let agreed = if self.is_agreed {
            "people agreed with it"
        } else {
            "people did not agree with it yet"
        };
        let steps = self.steps.iter().map(|step| {
            let state = crate::describe::word(&step.state);
            format!("- {} ({state})\n", step.text)
        });
        let steps: String = steps.collect();
        format!("The plan {:?}, {agreed}:\n{steps}", self.title)
    }

    /// What to tell a model that stopped halfway.
    pub(crate) fn reminder(&self) -> Option<String> {
        let failed = self.steps.iter().any(|s| s.state == State::Failed);
        let is_open = |s: &&Step| matches!(s.state, State::Waiting | State::Working);
        let next = self.steps.iter().find(is_open)?;
        (self.is_agreed && !failed).then(|| {
            format!(
                "The plan is not finished. The next step is {:?}. Go on with it, and keep the \
                 plan up to date with update_plan. If you need people for it, ask them a question.",
                next.text
            )
        })
    }
}

pub const TOOLS: &[Def] = &[Def {
    name: "update_plan",
    group: Group::Editing,
    about: "Shows people a checklist for work with three steps or more. Give all steps every time, with how far they are. A new plan needs their agreement before you start, unless they asked you to just do it.",
    input: || {
        let step = object(&[
            ("text*", text("What will be done, in a few words")),
            (
                "state",
                one_of(
                    "How far it is. Usually waiting",
                    &["waiting", "working", "done", "failed"],
                ),
            ),
        ]);
        object(&[
            ("title*", text("What the whole is for")),
            ("steps*", list("All steps in order", step)),
            ("agreed*", switch("Whether people agreed with this plan")),
        ])
    },
    run: update_plan,
    label: "Update the plan",
}];

#[derive(Deserialize)]
struct UpdatePlan {
    title: String,
    steps: Vec<Step>,
    agreed: bool,
}

fn update_plan(tools: &mut Toolbox, input: Value, _: &Cancel) -> Result<Output, String> {
    let UpdatePlan {
        title,
        steps,
        agreed,
    } = parse(input)?;
    if steps.is_empty() {
        return Err("A plan needs steps".into());
    }
    let plan = Plan {
        title,
        steps,
        is_agreed: agreed,
    };
    tools.host.show_plan(&plan);
    let words = if plan.is_done() {
        "The plan is finished."
    } else if plan.is_agreed {
        "People see how far it is."
    } else {
        "People see the plan. Stop now and wait for what they say about it."
    };
    tools.plan = Some(plan);
    tools.follows_plan = true;
    Ok(words.to_string().into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_agreed_plans_remind() {
        let step = |text: &str, state| Step {
            text: text.into(),
            state,
        };
        let mut plan = Plan {
            title: "Trim".into(),
            steps: vec![step("Cut", State::Done), step("Join", State::Waiting)],
            is_agreed: false,
        };
        assert_eq!(plan.reminder(), None);
        plan.is_agreed = true;
        assert!(plan.reminder().unwrap().contains("\"Join\""));
        plan.steps[0].state = State::Failed;
        assert_eq!(plan.reminder(), None);
        plan.steps = vec![step("Cut", State::Done)];
        assert_eq!(plan.reminder(), None);
        assert!(plan.is_done());
    }
}

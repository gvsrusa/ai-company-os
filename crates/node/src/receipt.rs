use aicos_models::receipt::{self, Receipt};
use napi::bindgen_prelude::{Either, Null, Utf16String};
use napi_derive::napi;

#[napi(object)]
pub struct ReceiptFields {
    pub object: Option<Utf16String>,
    pub id: Option<Utf16String>,
    pub model: Option<Utf16String>,
    pub created: Option<f64>,
    pub prompt: Option<f64>,
    pub completion: Option<f64>,
}
#[napi(object)]
pub struct UsageRecord {
    pub id: Utf16String,
    pub model: Utf16String,
    pub created: Either<f64, Null>,
    pub prompt_tokens: f64,
    pub completion_tokens: f64,
}
#[napi(object)]
pub struct Lookup {
    pub kind: String,
    pub reason: Option<String>,
    pub record: Option<UsageRecord>,
}
#[napi]
pub fn model_usage_receipt(fields: Option<ReceiptFields>, expected: Utf16String) -> Lookup {
    let record = fields.as_ref().map(|r| Receipt {
        object: r.object.as_deref(),
        id: r.id.as_deref(),
        model: r.model.as_deref(),
        created: r.created,
        prompt: r.prompt,
        completion: r.completion,
    });
    match receipt::validate(record, &expected) {
        Ok(usage) => Lookup {
            kind: "found".into(),
            reason: None,
            record: Some(UsageRecord {
                id: expected,
                model: usage.model.to_vec().into(),
                created: usage.created.map_or(Either::B(Null), Either::A),
                prompt_tokens: usage.prompt,
                completion_tokens: usage.completion,
            }),
        },
        Err(reason) => Lookup {
            kind: "unusable".into(),
            reason: Some(reason.into()),
            record: None,
        },
    }
}
#[napi]
pub fn same_receipt_model(route: Utf16String, model: Utf16String) -> bool {
    receipt::same_model(&route, &model)
}

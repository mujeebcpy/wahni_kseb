frappe.ui.form.on("Lead", {
    refresh(frm) {
        if (frm.is_new()) return;

        frm.add_custom_button(
            __("Check KSEB Grid Capacity"),
            () => open_kseb_lookup_dialog(frm),
            __("Action")
        );
        frm.add_custom_button(
            __("Install KSEB Bookmarklet"),
            () => open_bookmarklet_install_dialog(),
            __("Action")
        );
    }
});

// The transformer lookup is protected by Cloudflare Turnstile on the KSEB website, and KSEB
// accepts the token only from the browser that solved it. So the user completes the check in
// a KSEB tab and clicks our bookmarklet, which runs the lookup there and posts the result here.
const KSEB_VERIFY_URL = "https://wss.kseb.in/selfservices/reCap";
const KSEB_VERIFY_ORIGIN = "https://wss.kseb.in";
const KSEB_MESSAGE_TYPE = "wahni-kseb-turnstile";
const KSEB_BOOKMARKLET_VERSION = 4;
// ERPNext passes the consumer number to the bookmarklet in the KSEB tab's URL fragment.
const KSEB_CONSUMER_HASH = "wahni-consumer=";
const KSEB_BOOKMARKLET_USED_KEY = "wahni_kseb_bookmarklet_used";

function open_kseb_lookup_dialog(frm) {
    const consumer_no = frm.doc.custom_kseb_consumer_no;
    const mobile = frm.doc.custom_kseb_connected_mobile_no;
    if (!consumer_no) {
        frappe.msgprint(__("Set the KSEB Consumer Number on this Lead first."));
        return;
    }

    const methods = [{ label: __("Without bill details"), value: "without_bill" }];
    if (mobile) {
        methods.unshift({ label: __("Bill lookup"), value: "bill" });
    }

    const dialog = new frappe.ui.Dialog({
        title: __("Check KSEB Grid Capacity"),
        fields: [
            {
                fieldname: "method",
                fieldtype: "Select",
                label: __("Lookup Method"),
                options: methods,
                default: mobile ? "bill" : "without_bill",
                reqd: 1,
                onchange() {
                    dialog.__kseb.step = dialog.get_value("method") === "bill" && !dialog.__kseb.billDone ? "bill" : "verify";
                    update_lookup_dialog(dialog);
                }
            },
            {
                fieldname: "consumer_details",
                fieldtype: "HTML",
                options:
                    `<p><strong>${__("Consumer Number")}:</strong> ${frappe.utils.escape_html(consumer_no)}` +
                    (mobile ? `<br><strong>${__("Registered Mobile")}:</strong> ${frappe.utils.escape_html(mobile)}` : "") +
                    `</p>`
            },
            {
                fieldname: "method_note",
                fieldtype: "HTML"
            },
            {
                fieldname: "bill_captcha_image",
                fieldtype: "HTML"
            },
            {
                fieldname: "bill_captcha_code",
                fieldtype: "Data",
                label: __("Enter Bill CAPTCHA")
            },
            {
                fieldname: "verify_html",
                fieldtype: "HTML"
            },
            {
                fieldname: "kseb_result",
                fieldtype: "Small Text",
                label: __("KSEB Result"),
                description: __("Filled in by the bookmarklet. You can also paste the result it copied here.")
            }
        ],
        primary_action_label: __("Continue"),
        primary_action(values) {
            if (dialog.__kseb.step === "bill") {
                run_bill_lookup(frm, dialog, values);
                return;
            }
            save_transformer_capacity(frm, dialog, values.kseb_result);
        }
    });

    dialog.__kseb = {
        step: mobile ? "bill" : "verify",
        billDone: false,
        billSessionId: null,
        busy: false,
        consumerNo: consumer_no,
        popup: null
    };

    const on_message = (event) => {
        if (event.origin !== KSEB_VERIFY_ORIGIN) return;
        const data = event.data;
        if (!data || data.type !== KSEB_MESSAGE_TYPE || typeof data.result !== "string" || !data.result) return;
        if (data.v !== KSEB_BOOKMARKLET_VERSION) {
            frappe.show_alert({ message: __("A newer KSEB bookmarklet is available. Please reinstall it."), indicator: "orange" });
        }
        // Tell the bookmarklet the result arrived, so it can close the KSEB tab.
        if (event.source) {
            event.source.postMessage({ type: `${KSEB_MESSAGE_TYPE}-ack` }, event.origin);
        }
        dialog.set_value("kseb_result", data.result);
        save_transformer_capacity(frm, dialog, data.result);
    };
    window.addEventListener("message", on_message);
    dialog.onhide = () => {
        window.removeEventListener("message", on_message);
        if (dialog.__kseb.popup && !dialog.__kseb.popup.closed) {
            dialog.__kseb.popup.close();
        }
    };

    dialog.show();
    update_lookup_dialog(dialog);
}

function update_lookup_dialog(dialog) {
    const is_bill_step = dialog.__kseb.step === "bill";
    const without_bill = dialog.get_value("method") === "without_bill";

    dialog.get_field("method_note").$wrapper.html(
        without_bill
            ? `<p class="text-muted">${__("Retrieves section and transformer capacity only. Bill details are not retrieved.")}</p>`
            : `<p class="text-muted">${__("Retrieves bill details first, then the transformer capacity after the KSEB verification.")}</p>`
    );

    dialog.set_df_property("bill_captcha_image", "hidden", !is_bill_step);
    dialog.set_df_property("bill_captcha_code", "hidden", !is_bill_step);
    dialog.set_df_property("bill_captcha_code", "reqd", is_bill_step);
    dialog.set_df_property("verify_html", "hidden", is_bill_step);
    dialog.set_df_property("kseb_result", "hidden", is_bill_step);
    dialog.get_primary_btn().text(is_bill_step ? __("Fetch Bill Details") : __("Fetch Capacity"));

    if (is_bill_step) {
        if (!dialog.__kseb.billSessionId) {
            load_bill_captcha(dialog);
        }
    } else {
        render_verify_step(dialog);
    }
}

function render_verify_step(dialog, status) {
    const consumer_no = dialog.__kseb.consumerNo;
    const $wrapper = dialog.get_field("verify_html").$wrapper;
    $wrapper.html(`
        ${dialog.__kseb.billDone ? `<p class="text-success">${__("Bill details saved.")}</p>` : ""}
        <ol class="text-muted" style="padding-left: 18px;">
            <li>${__("Click <b>Verify on KSEB</b>. The KSEB page opens in a new tab.")}</li>
            <li>${__("Complete the Cloudflare check there. Do not press KSEB's own button or type a consumer number.")}</li>
            <li>${__("Click the <b>KSEB → ERPNext</b> bookmarklet. It checks the capacity and sends it here.")}</li>
        </ol>
        <p><button type="button" class="btn btn-primary btn-sm kseb-open-verify">${__("Verify on KSEB")}</button></p>
        <p class="kseb-verify-status ${status && status.error ? "text-danger" : "text-muted"}">
            ${frappe.utils.escape_html((status && status.message) || "")}
        </p>
        <div class="kseb-bookmarklet-help"></div>
    `);
    $wrapper.find(".kseb-open-verify").on("click", () => open_kseb_verify_window(dialog, consumer_no));
    render_bookmarklet_help($wrapper.find(".kseb-bookmarklet-help"), bookmarklet_used());
}

function set_verify_status(dialog, message, error = false) {
    dialog.get_field("verify_html").$wrapper.find(".kseb-verify-status")
        .toggleClass("text-danger", error)
        .toggleClass("text-muted", !error)
        .text(message);
}

function open_kseb_verify_window(dialog, consumer_no) {
    dialog.set_value("kseb_result", "");
    // Must run in the click handler, or the browser blocks the popup. No "noopener":
    // the bookmarklet needs window.opener to send the result back. No window features either:
    // Chrome hides the bookmarks bar in popup windows, so open a normal tab instead.
    const popup = window.open(`${KSEB_VERIFY_URL}#${KSEB_CONSUMER_HASH}${encodeURIComponent(consumer_no)}`, "kseb_verify");
    if (!popup) {
        frappe.msgprint(__("The browser blocked the KSEB window. Allow popups for this site and try again."));
        return;
    }
    dialog.__kseb.popup = popup;
    set_verify_status(dialog, __("Waiting for the KSEB verification..."));
}

function run_bill_lookup(frm, dialog, values) {
    if (!dialog.__kseb.billSessionId) {
        frappe.msgprint(__("Please wait for the CAPTCHA to load or refresh it."));
        return;
    }
    frappe.call({
        method: "wahni_kseb.api.fetch_bill_details",
        args: {
            lead: frm.doc.name,
            bill_captcha_code: values.bill_captcha_code,
            bill_session_id: dialog.__kseb.billSessionId
        },
        freeze: true,
        freeze_message: __("Fetching KSEB bill details..."),
        callback(r) {
            if (!r.message) return;
            dialog.__kseb.billDone = true;
            dialog.__kseb.step = "verify";
            update_lookup_dialog(dialog);
        },
        error(xhr) {
            const message = get_frappe_error_message(xhr);
            // A CAPTCHA can be submitted only once, so load a new one after every failure.
            load_bill_captcha(dialog);
            if (is_kseb_validation_error(message) || is_kseb_captcha_error(message)) return;

            frappe.confirm(
                __("Bill lookup failed. Would you like to continue without bill details?"),
                () => dialog.set_value("method", "without_bill")
            );
        }
    });
}

function save_transformer_capacity(frm, dialog, kseb_result) {
    if (dialog.__kseb.busy) return;
    if (!kseb_result) {
        frappe.msgprint(__("Complete the KSEB verification and click the bookmarklet first."));
        return;
    }
    dialog.__kseb.busy = true;
    set_verify_status(dialog, __("Saving transformer capacity..."));
    frappe.call({
        method: "wahni_kseb.api.save_transformer_capacity",
        args: {
            lead: frm.doc.name,
            kseb_result: kseb_result,
            without_bill: dialog.get_value("method") === "without_bill" ? 1 : 0
        },
        freeze: true,
        freeze_message: __("Saving KSEB grid availability..."),
        callback(r) {
            if (!r.message) return;
            mark_bookmarklet_used();
            dialog.hide();
            show_grid_check_result(r.message);
        },
        error(r) {
            dialog.set_value("kseb_result", "");
            const message = get_frappe_error_message(r);
            set_verify_status(
                dialog,
                is_kseb_bookmarklet_error(message)
                    ? __("Reinstall the KSEB bookmarklet, then click Verify on KSEB and try again.")
                    : __("Could not save the transformer capacity. Click Verify on KSEB to try again."),
                true
            );
        },
        always() {
            dialog.__kseb.busy = false;
        }
    });
}

function load_bill_captcha(dialog) {
    const $wrapper = dialog.get_field("bill_captcha_image").$wrapper;
    const label = __("Bill CAPTCHA");
    dialog.__kseb.billSessionId = null;
    dialog.set_value("bill_captcha_code", "");
    $wrapper.html(
        `<label class="control-label">${label}</label>` +
        `<p class="text-muted">${__("Loading CAPTCHA...")}</p>`
    );
    frappe.call({
        method: "wahni_kseb.api.get_bill_captcha",
        freeze: true,
        freeze_message: __("Loading KSEB CAPTCHA..."),
        callback(r) {
            if (!r.message || !r.message.image || !r.message.session_id) return;
            dialog.__kseb.billSessionId = r.message.session_id;
            $wrapper.html(
                `<label class="control-label">${label}</label><div>` +
                `<img src="${frappe.utils.escape_html(r.message.image)}" alt="${label}" style="width: 360px; max-width: 100%; height: auto; image-rendering: auto;"> ` +
                `<button type="button" class="btn btn-default btn-xs kseb-refresh-captcha">${__("Refresh")}</button></div>`
            );
            $wrapper.find(".kseb-refresh-captcha").on("click", () => load_bill_captcha(dialog));
        }
    });
}

function show_grid_check_result(result) {
    frappe.msgprint({
        title: __("KSEB Grid Check Complete"),
        message: __("Available Capacity: {0} kW", [result.data.balance_available]),
        indicator: "green"
    });
    frappe.set_route("Form", "KSEB Grid Check", result.name);
}

// Bookmarklet

function kseb_bookmarklet_url() {
    // The result is only ever posted to this ERPNext site's origin.
    const target = JSON.stringify(window.location.origin);
    const source =
        `(async()=>{` +
        `if(location.origin!=="${KSEB_VERIFY_ORIGIN}"){alert("Open the KSEB DTR Capacity page from ERPNext first.");return;}` +
        `const t=(document.querySelector('[name="cf-turnstile-response"]')||{}).value;` +
        `if(!t){alert("Complete the Cloudflare check on this page first.");return;}` +
        `const h=location.hash.split("${KSEB_CONSUMER_HASH}")[1];` +
        `const c=h?decodeURIComponent(h):"";` +
        `if(!/^\\d{13}$/.test(c)){alert("Open this page with the Verify on KSEB button in ERPNext.");return;}` +
        // The same request KSEB's own Check Capacity button makes, so the token is accepted.
        `let d;` +
        `try{const r=await fetch("/selfservices/getDTRAvailable",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},` +
        `body:new URLSearchParams({consumerNum:c,"cf-turnstile-response":t})});d=await r.json();}` +
        `catch(e){alert("KSEB lookup failed: "+e);return;}` +
        // The token and KSEB's session nonce are single use; get a new check for the next try.
        `if(window.wssTurnstileReset)window.wssTurnstileReset();` +
        `if(String(d.err_flag)!=="0"){alert("KSEB: "+(d.disp_msg||"Lookup failed")+"\\nComplete the Cloudflare check again and click the bookmarklet.");return;}` +
        `const v=JSON.stringify({v:${KSEB_BOOKMARKLET_VERSION},consumer_no:c,response:d});` +
        `const copy=(m)=>navigator.clipboard.writeText(v).then(()=>alert(m+"Result copied. Paste it in the KSEB Result field in ERPNext."),` +
        `()=>prompt(m+"Copy this and paste it in the KSEB Result field in ERPNext:",v));` +
        `if(!window.opener){copy("");return;}` +
        // Close the tab only after ERPNext confirms it received the result. A message to the
        // wrong origin (bookmarklet installed from another ERPNext URL) is dropped silently.
        `let done=false;` +
        `addEventListener("message",(e)=>{if(e.origin===${target}&&e.data&&e.data.type==="${KSEB_MESSAGE_TYPE}-ack"){done=true;window.close();}});` +
        `window.opener.postMessage({type:"${KSEB_MESSAGE_TYPE}",v:${KSEB_BOOKMARKLET_VERSION},result:v},${target});` +
        `setTimeout(()=>{if(!done)copy("ERPNext at "+${target}+" did not respond. Keep the grid check dialog open, and reinstall the bookmarklet from the ERPNext address you are using.\\n\\n");},2000);` +
        `})();`;
    return "javascript:" + encodeURIComponent(source);
}

function render_bookmarklet_help($container, collapsed) {
    $container.html(`
        <details ${collapsed ? "" : "open"}>
            <summary class="text-muted">${__("First time on this browser? Install the bookmarklet")}</summary>
            <div style="margin-top: 8px;">
                <p class="text-muted">${__("Drag this button to your bookmarks bar. Press Ctrl+Shift+B if the bar is hidden.")}</p>
                <p>
                    <a class="btn btn-default btn-sm kseb-bookmarklet-link">${__("KSEB → ERPNext")}</a>
                    <button type="button" class="btn btn-link btn-sm kseb-copy-bookmarklet">${__("Copy code instead")}</button>
                </p>
                <p class="text-muted small">${__("If dragging does not work, create a new bookmark named \"KSEB → ERPNext\" and paste the copied code as its URL.")}</p>
            </div>
        </details>
    `);
    const url = kseb_bookmarklet_url();
    // Set with attr() so the javascript: URL is not altered by HTML sanitising.
    $container.find(".kseb-bookmarklet-link").attr("href", url).on("click", (event) => {
        event.preventDefault();
        frappe.show_alert(__("Drag this button to your bookmarks bar instead of clicking it."));
    });
    $container.find(".kseb-copy-bookmarklet").on("click", () => frappe.utils.copy_to_clipboard(url));
}

function open_bookmarklet_install_dialog() {
    const dialog = new frappe.ui.Dialog({
        title: __("Install KSEB Bookmarklet"),
        fields: [{ fieldname: "help", fieldtype: "HTML" }]
    });
    const $wrapper = dialog.get_field("help").$wrapper;
    $wrapper.html(`
        <p>${__("The bookmarklet checks the transformer capacity on the KSEB website and sends it to ERPNext. Install it once on each browser.")}</p>
        <div class="kseb-bookmarklet-help"></div>
    `);
    render_bookmarklet_help($wrapper.find(".kseb-bookmarklet-help"), false);
    dialog.show();
}

function bookmarklet_used() {
    try {
        return window.localStorage.getItem(KSEB_BOOKMARKLET_USED_KEY) === "1";
    } catch (e) {
        return false;
    }
}

function mark_bookmarklet_used() {
    try {
        window.localStorage.setItem(KSEB_BOOKMARKLET_USED_KEY, "1");
    } catch (e) {
        // Storage can be blocked; the help box then just stays expanded.
    }
}

// Errors

function get_frappe_error_message(r) {
    // Frappe passes the parsed response for a ValidationError (417), and the xhr otherwise.
    try {
        const response = r && r.responseText !== undefined ? JSON.parse(r.responseText || "{}") : (r || {});
        return response._server_messages ? JSON.parse(response._server_messages).join(" ") : (response.exception || "");
    } catch (e) {
        return (r && r.responseText) || "";
    }
}

function is_kseb_captcha_error(message) {
    return /captcha rejected by kseb|captcha is required/i.test(message);
}

function is_kseb_bookmarklet_error(message) {
    return /reinstall the kseb bookmarklet/i.test(message);
}

function is_kseb_validation_error(message) {
    return /validation error|on the lead first|invalid consumer number|invalid mobile number/i.test(message);
}
